// Demo seed - populates the workspace of a real Supabase auth user with a
// fabricated employee handbook (a real PDF, uploaded to Storage and fully
// indexed), cited conversations, comment threads, citation audits, and
// message metrics, so every screen has something to show.
//
//   yarn seed                                # interactive menu (recommended)
//   DEMO_USER_ID=<uuid> yarn seed            # non-interactive
//
// Chunks are embedded through the real Voyage pipeline so retrieval works on
// live questions asked during a demo; everything an LLM would produce at chat
// time (answers, agent traces, audit verdicts) is fabricated instead of
// generated, so the seed spends no Anthropic tokens.
//
// We run via `yarn seed` rather than `yarn prisma db seed` because Prisma's
// child-process spawning swallows stdin in some setups, which breaks the
// interactive prompt. The script is still wired up under prisma.config.ts
// for environments where `prisma db seed` is preferred.

import { randomUUID } from "node:crypto";

import { input, select } from "@inquirer/prompts";
import { loadEnvConfig } from "@next/env";
import { PrismaPg } from "@prisma/adapter-pg";
import { type Prisma, PrismaClient } from "@prisma/client";
import { createClient as createSupabaseClient, type SupabaseClient } from "@supabase/supabase-js";
import { nanoid } from "nanoid";
import pc from "picocolors";

import type { AgentState } from "@/lib/agents/state";
import { chunkDocument, type RawChunk } from "@/lib/ingestion/chunk";
import { buildEmbeddingInput } from "@/lib/ingestion/contextual-retrieval";
import { embedTexts } from "@/lib/ingestion/embed";
import type { RetrievedChunk } from "@/lib/retrieval/types";

import { buildHandbook, HANDBOOK_FILE_NAME, HANDBOOK_MIME_TYPE } from "./seed-data/handbook";

loadEnvConfig(process.cwd());

const databaseUrl = process.env.DATABASE_URL;
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;

if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL is not set. Copy .env.example to .env.local and fill in your Supabase connection strings.",
  );
}
if (!supabaseUrl) {
  throw new Error("NEXT_PUBLIC_SUPABASE_URL is not set.");
}
if (!supabaseSecretKey) {
  throw new Error("SUPABASE_SECRET_KEY is not set.");
}
if (!process.env.VOYAGE_API_KEY) {
  throw new Error(
    "VOYAGE_API_KEY is not set. The seed embeds the demo document through the real pipeline so retrieval works during the demo.",
  );
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DOCUMENTS_BUCKET = "cite-documents";
const ORG_SLUG = "cite-demo";
const ORG_NAME = "Meridian Labs";
const COLLECTION_NAME = "Company Policies";
const COLLECTION_DESCRIPTION = "People-ops and security policies for all Meridian Labs employees.";
const MAX_CITATION_QUOTE_LEN = 500;

interface AuthUserSummary {
  id: string;
  email: string;
  name: string;
}

function makeAdminClient(): SupabaseClient {
  return createSupabaseClient(supabaseUrl!, supabaseSecretKey!, {
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

function summarize(u: {
  id: string;
  email?: string | null;
  user_metadata?: Record<string, unknown> | null;
}): AuthUserSummary {
  const meta = (u.user_metadata ?? {}) as { full_name?: unknown; name?: unknown };
  const name =
    (typeof meta.full_name === "string" && meta.full_name) ||
    (typeof meta.name === "string" && meta.name) ||
    u.email ||
    u.id;
  return { id: u.id, email: u.email ?? "(no email)", name };
}

async function listSupabaseUsers(): Promise<AuthUserSummary[]> {
  const admin = makeAdminClient();
  const { data, error } = await admin.auth.admin.listUsers({ perPage: 100 });
  if (error) throw error;
  return data.users.map(summarize);
}

async function fetchSupabaseUser(userId: string): Promise<AuthUserSummary> {
  const admin = makeAdminClient();
  const { data, error } = await admin.auth.admin.getUserById(userId);
  if (error || !data.user) {
    throw new Error(
      `No Supabase auth user with id ${userId}. Sign up via the app first, then re-run the seed.`,
    );
  }
  return summarize(data.user);
}

async function resolveDemoUser(): Promise<AuthUserSummary> {
  const fromEnv = process.env.DEMO_USER_ID?.trim();
  if (fromEnv) {
    if (!UUID_REGEX.test(fromEnv)) {
      throw new Error(`DEMO_USER_ID is not a valid UUID: ${fromEnv}`);
    }
    return fetchSupabaseUser(fromEnv);
  }

  const method = await select<"browse" | "manual">({
    message: "How do you want to pick the demo user?",
    choices: [
      { name: "Browse Supabase users (recommended)", value: "browse" },
      { name: "Enter UUID manually", value: "manual" },
    ],
    default: "browse",
  });

  if (method === "manual") {
    const id = await input({
      message: "Supabase user UUID:",
      validate: (v) => UUID_REGEX.test(v.trim()) || "Not a valid UUID",
    });
    return fetchSupabaseUser(id.trim());
  }

  process.stdout.write(pc.dim("Loading users from Supabase...\n"));
  const users = await listSupabaseUsers();
  if (users.length === 0) {
    throw new Error("No Supabase users found. Sign up via the app first.");
  }

  const selectedId = await select<string>({
    message: "Pick a user:",
    pageSize: 12,
    choices: users.map((u) => ({
      name: `${u.name}  ${pc.dim(`<${u.email}>`)}  ${pc.gray(u.id)}`,
      value: u.id,
      short: u.name,
    })),
  });

  return users.find((u) => u.id === selectedId)!;
}

const adapter = new PrismaPg({ connectionString: databaseUrl });
const prisma = new PrismaClient({ adapter });

// ── Demo narrative ──────────────────────────────────────────────
// Chunks are addressed by an `anchor` substring of the handbook text; the
// seed resolves anchors against whatever chunkDocument() produced, so the
// fixtures survive changes to chunk sizing. Citation markers [n] in assistant
// content map to the n-th entry of `citations` (same rule as the chat route:
// finalChunks[n - 1]).

const ANCHORS = {
  welcome: "single source of truth",
  timeOff: "15 days of paid time off per year",
  remoteAndTravel: "one-time home office stipend of $500",
  security: "enrolled in MDM within 7 days",
  benefits: "$1,000 annual learning budget",
} as const;

type AnchorKey = keyof typeof ANCHORS;

interface SeedUserTurn {
  role: "user";
  content: string;
}

interface SeedAssistantTurn {
  role: "assistant";
  content: string;
  citations: AnchorKey[];
  classify: { shape: "simple" | "decompose"; reasoning: string };
  subQueries: string[];
  rounds: { query: string; anchors: AnchorKey[] }[];
  sufficiency: { verdict: "sufficient" | "insufficient"; reasoning: string };
  audits: {
    displayIndex: number;
    verdict: "SUPPORTED" | "PARTIAL" | "UNSUPPORTED";
    reasoning: string;
    confidence: number;
  }[];
  metrics: {
    classifyMs: number;
    retrievalMs: number;
    sufficiencyMs: number;
    synthesisMs: number;
    inputTokens: number;
    outputTokens: number;
    chunksRetrieved: number;
  };
}

type SeedTurn = SeedUserTurn | SeedAssistantTurn;

interface SeedConversation {
  title: string;
  hoursAgo: number;
  turns: SeedTurn[];
}

const CONVERSATIONS: SeedConversation[] = [
  {
    title: "New hire security and stipends",
    hoursAgo: 48,
    turns: [
      {
        role: "user",
        content:
          "I'm onboarding a new engineer next week. What security setup do they need to finish in their first week, and what home office stipends can they claim?",
      },
      {
        role: "assistant",
        content:
          "Here's what your new engineer needs to know.\n\n" +
          "Security setup: their company laptop must be enrolled in MDM within 7 days of their start date, with full-disk encryption and automatic OS updates enforced by the MDM profile, and two-factor authentication is required on every work account with credentials stored in the company 1Password vault [1]. Suspected incidents, including a lost device, must be reported to security@meridianlabs.com within 24 hours [1].\n\n" +
          "Stipends: they can claim a one-time $500 home office stipend plus a $50 monthly internet reimbursement, or up to $200 per month for a coworking membership instead of the internet reimbursement [2].",
        citations: ["security", "remoteAndTravel"],
        classify: {
          shape: "decompose",
          reasoning:
            "The question asks about two unrelated policy areas (security onboarding and stipends), so it splits into independent sub-queries.",
        },
        subQueries: [
          "security requirements for new hire devices and accounts",
          "home office stipend and reimbursement policy",
        ],
        rounds: [
          {
            query: "security requirements for new hire devices and accounts",
            anchors: ["security", "welcome"],
          },
          {
            query: "home office stipend and reimbursement policy",
            anchors: ["remoteAndTravel", "benefits"],
          },
        ],
        sufficiency: {
          verdict: "sufficient",
          reasoning:
            "The retrieved passages cover both device/account security requirements and the stipend amounts.",
        },
        audits: [
          {
            displayIndex: 1,
            verdict: "SUPPORTED",
            reasoning:
              "The passage states MDM enrollment within 7 days, enforced full-disk encryption, mandatory two-factor authentication, the 1Password requirement, and 24-hour incident reporting.",
            confidence: 0.96,
          },
          {
            displayIndex: 2,
            verdict: "SUPPORTED",
            reasoning:
              "The passage lists the one-time $500 stipend, the $50 monthly internet reimbursement, and the $200 per month coworking alternative.",
            confidence: 0.94,
          },
        ],
        metrics: {
          classifyMs: 420,
          retrievalMs: 1650,
          sufficiencyMs: 610,
          synthesisMs: 4200,
          inputTokens: 8400,
          outputTokens: 310,
          chunksRetrieved: 4,
        },
      },
      { role: "user", content: "Nice. Do they also get a learning budget?" },
      {
        role: "assistant",
        content:
          "Yes. Every employee has a $1,000 annual learning budget for courses, books, and conferences, plus a $300 annual wellness allowance [1].",
        citations: ["benefits"],
        classify: {
          shape: "simple",
          reasoning: "A single factual follow-up about one benefit; no decomposition needed.",
        },
        subQueries: [],
        rounds: [
          { query: "learning budget for employees", anchors: ["benefits", "remoteAndTravel"] },
        ],
        sufficiency: {
          verdict: "sufficient",
          reasoning: "The benefits passage states the learning budget amount directly.",
        },
        audits: [
          {
            displayIndex: 1,
            verdict: "SUPPORTED",
            reasoning:
              "The passage grants a $1,000 annual learning budget and a $300 annual wellness allowance.",
            confidence: 0.97,
          },
        ],
        metrics: {
          classifyMs: 380,
          retrievalMs: 820,
          sufficiencyMs: 540,
          synthesisMs: 2600,
          inputTokens: 5100,
          outputTokens: 130,
          chunksRetrieved: 2,
        },
      },
    ],
  },
  {
    title: "PTO and parental leave",
    hoursAgo: 26,
    turns: [
      {
        role: "user",
        content: "How much PTO do we get, and can unused days roll over?",
      },
      {
        role: "assistant",
        content:
          "Full-time employees receive 15 days of PTO per year, accruing at 1.25 days per month from your start date [1]. Up to 5 unused days roll over into the next calendar year, but carryover days expire if not used by March 31 [1]. Sick leave is separate: 10 paid sick days per year that do not roll over [1].",
        citations: ["timeOff"],
        classify: {
          shape: "simple",
          reasoning: "One policy area (time off); a single retrieval round answers it.",
        },
        subQueries: [],
        rounds: [{ query: "PTO accrual and carryover policy", anchors: ["timeOff", "benefits"] }],
        sufficiency: {
          verdict: "sufficient",
          reasoning: "The time-off passage covers accrual, carryover, and sick leave.",
        },
        audits: [
          {
            displayIndex: 1,
            verdict: "SUPPORTED",
            reasoning:
              "The passage states 15 PTO days accruing at 1.25 per month, a 5-day carryover capped at March 31, and 10 separate sick days.",
            confidence: 0.98,
          },
        ],
        metrics: {
          classifyMs: 350,
          retrievalMs: 900,
          sufficiencyMs: 580,
          synthesisMs: 3100,
          inputTokens: 5600,
          outputTokens: 210,
          chunksRetrieved: 2,
        },
      },
      { role: "user", content: "What about parental leave for new parents?" },
      {
        role: "assistant",
        content:
          "All new parents get 16 weeks of fully paid parental leave, which can be split into two blocks within the first 12 months after birth or adoption [1].",
        citations: ["timeOff"],
        classify: {
          shape: "simple",
          reasoning: "Direct follow-up on a single leave policy.",
        },
        subQueries: [],
        rounds: [{ query: "parental leave policy", anchors: ["timeOff", "welcome"] }],
        sufficiency: {
          verdict: "sufficient",
          reasoning: "The time-off passage includes the parental leave terms.",
        },
        audits: [
          {
            displayIndex: 1,
            verdict: "PARTIAL",
            reasoning:
              "The passage grants 16 weeks only to primary caregivers; secondary caregivers receive 8 weeks, so the claim over-generalizes to all new parents.",
            confidence: 0.55,
          },
        ],
        metrics: {
          classifyMs: 340,
          retrievalMs: 860,
          sufficiencyMs: 520,
          synthesisMs: 2400,
          inputTokens: 5200,
          outputTokens: 120,
          chunksRetrieved: 2,
        },
      },
    ],
  },
  {
    title: "Travel per diem",
    hoursAgo: 3,
    turns: [
      {
        role: "user",
        content: "What's the per diem for international trips, and does it cover meals?",
      },
      {
        role: "assistant",
        content:
          "International travel has a per diem of $110 per day, covering meals and incidentals, and all travel must be booked through TravelPerk [1]. Checked luggage lost in transit is reimbursed up to $500 [2].",
        citations: ["remoteAndTravel", "benefits"],
        classify: {
          shape: "simple",
          reasoning: "A single travel-policy question.",
        },
        subQueries: [],
        rounds: [
          {
            query: "per diem for international business travel",
            anchors: ["remoteAndTravel", "benefits", "security"],
          },
        ],
        sufficiency: {
          verdict: "sufficient",
          reasoning: "The travel passage states both per diem rates and what they cover.",
        },
        audits: [
          {
            displayIndex: 1,
            verdict: "SUPPORTED",
            reasoning:
              "The passage sets the international per diem at $110 per day covering meals and incidentals, booked through TravelPerk.",
            confidence: 0.95,
          },
          {
            displayIndex: 2,
            verdict: "UNSUPPORTED",
            reasoning:
              "The passage covers health, retirement, and learning benefits; it says nothing about reimbursement for lost luggage.",
            confidence: 0.08,
          },
        ],
        metrics: {
          classifyMs: 360,
          retrievalMs: 880,
          sufficiencyMs: 550,
          synthesisMs: 2900,
          inputTokens: 5400,
          outputTokens: 150,
          chunksRetrieved: 3,
        },
      },
    ],
  },
];

// Comment threads. Message comments attach to a turn (conversation index +
// turn index); region comments attach to a handbook block found by its
// leading text.
const MESSAGE_COMMENTS = [
  {
    conversation: 1,
    turn: 3,
    body: "The audit flagged this one - the 16 weeks only applies to primary caregivers. Can we reword before sharing with the team?",
    replies: ["Good catch. I'll re-ask scoped to primary vs secondary caregivers."],
    resolved: false,
  },
];

const REGION_COMMENTS = [
  {
    segmentPrefix: "Full-time employees receive 15 days",
    body: "Legal asked us to clarify whether carryover days expire at the end of Q1 or the end of March.",
    replies: [] as string[],
    resolved: false,
  },
  {
    segmentPrefix: "All business travel must be booked",
    body: "Is TravelPerk still the booking tool after the Navan trial?",
    replies: ["Yes, the trial ended in May; TravelPerk stays."],
    resolved: true,
  },
];

const INVITE_EMAIL = "taylor.reed@meridianlabs.com";

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

function step(message: string): void {
  console.log(`${pc.dim(">")} ${message}`);
}

function asJson(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

interface SeededChunk {
  id: string;
  raw: RawChunk;
}

/** Resolves an anchor substring to the seeded chunk that contains it. */
function chunkByAnchor(chunks: SeededChunk[], key: AnchorKey): SeededChunk {
  const anchor = ANCHORS[key];
  const hit = chunks.find((c) => c.raw.text.includes(anchor));
  if (!hit) throw new Error(`No chunk contains anchor "${anchor}"`);
  return hit;
}

function toRetrievedChunk(
  chunk: SeededChunk,
  documentId: string,
  documentName: string,
  score: number,
): RetrievedChunk {
  return {
    chunkId: chunk.id,
    documentId,
    documentName,
    text: chunk.raw.text,
    location: chunk.raw.location,
    score,
  };
}

async function main(): Promise<void> {
  console.log(pc.bold("\nCite demo seed\n"));

  const demoUser = await resolveDemoUser();
  console.log(`\n${pc.green("Using")} ${pc.bold(demoUser.name)} ${pc.dim(`<${demoUser.email}>`)}`);
  console.log(`${pc.dim("id:")} ${pc.gray(demoUser.id)}\n`);

  step("Upserting user mirror in public.users");
  const user = await prisma.user.upsert({
    where: { id: demoUser.id },
    create: {
      id: demoUser.id,
      email: demoUser.email,
      name: demoUser.name,
      avatarUrl: null,
    },
    update: { email: demoUser.email, name: demoUser.name },
  });
  step(`User row ok (${pc.gray(user.id)})`);

  step(`Upserting organization '${ORG_SLUG}'`);
  const org = await prisma.organization.upsert({
    where: { slug: ORG_SLUG },
    create: { name: ORG_NAME, slug: ORG_SLUG },
    update: {},
  });
  step(`Organization ok (${pc.gray(org.id)})`);

  step("Upserting membership (admin)");
  await prisma.membership.upsert({
    where: { orgId_userId: { orgId: org.id, userId: user.id } },
    create: { orgId: org.id, userId: user.id, role: "ADMIN" },
    update: { role: "ADMIN" },
  });
  step("Membership ok");

  step("Clearing existing demo data");
  // CitationAudit, MessageMetrics, and Comment reference their targets without
  // FK cascades (polymorphic or plain uuid columns), so they go first.
  await prisma.messageMetrics.deleteMany({ where: { orgId: org.id } });
  await prisma.citationAudit.deleteMany({ where: { orgId: org.id } });
  await prisma.comment.deleteMany({ where: { orgId: org.id } });
  await prisma.invite.deleteMany({ where: { orgId: org.id } });
  const staleDocs = await prisma.document.findMany({
    where: { orgId: org.id },
    select: { storagePath: true },
  });
  const deleted = await prisma.collection.deleteMany({ where: { orgId: org.id } });
  step(`Deleted ${deleted.count} collections (documents and conversations cascade)`);

  const storage = makeAdminClient().storage.from(DOCUMENTS_BUCKET);
  if (staleDocs.length > 0) {
    const { error } = await storage.remove(staleDocs.map((d) => d.storagePath));
    if (error) {
      step(pc.yellow(`Storage cleanup skipped: ${error.message}`));
    } else {
      step(`Removed ${staleDocs.length} stale storage object(s)`);
    }
  }

  step(`Creating collection '${COLLECTION_NAME}'`);
  const documentCreatedAt = hoursAgo(72);
  const collection = await prisma.collection.create({
    data: {
      orgId: org.id,
      name: COLLECTION_NAME,
      description: COLLECTION_DESCRIPTION,
      createdByUserId: user.id,
      createdAt: documentCreatedAt,
      updatedAt: documentCreatedAt,
    },
  });

  step("Fabricating handbook PDF and uploading to Storage");
  const { pdf, normalized } = buildHandbook();
  const safeName = HANDBOOK_FILE_NAME.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const storagePath = `${org.id}/${nanoid()}-${safeName}`;
  const { error: uploadError } = await storage.upload(storagePath, pdf, {
    contentType: HANDBOOK_MIME_TYPE,
    upsert: false,
  });
  if (uploadError) throw new Error(`Storage upload failed: ${uploadError.message}`);
  step(`Uploaded ${pc.gray(storagePath)} (${pdf.length} bytes)`);

  step("Creating document row");
  const document = await prisma.document.create({
    data: {
      orgId: org.id,
      collectionId: collection.id,
      name: HANDBOOK_FILE_NAME,
      format: "PDF",
      status: "EMBEDDING",
      storagePath,
      mimeType: HANDBOOK_MIME_TYPE,
      sizeBytes: pdf.length,
      pageCount: normalized.pageCount ?? null,
      createdByUserId: user.id,
      createdAt: documentCreatedAt,
      updatedAt: documentCreatedAt,
    },
  });

  step("Chunking and embedding through the real pipeline");
  const rawChunks = chunkDocument(normalized);
  const embeddings = await embedTexts(rawChunks.map((c) => buildEmbeddingInput(c)));
  step(`${rawChunks.length} chunks embedded via Voyage`);

  await prisma.documentPart.createMany({
    data: normalized.parts.map((p) => ({
      orgId: org.id,
      documentId: document.id,
      index: p.index,
      body: p.body,
      metadata: asJson(p.metadata),
    })),
  });
  const parts = await prisma.documentPart.findMany({
    where: { documentId: document.id },
    select: { id: true, index: true },
  });
  const partIdByIndex = new Map(parts.map((p) => [p.index, p.id]));

  const chunks: SeededChunk[] = rawChunks.map((raw) => ({ id: randomUUID(), raw }));
  await prisma.documentChunk.createMany({
    data: chunks.map(({ id, raw }) => ({
      id,
      orgId: org.id,
      documentId: document.id,
      partId: partIdByIndex.get(raw.partIndex)!,
      index: raw.index,
      text: raw.text,
      tokenCount: raw.tokenCount,
      location: asJson(raw.location),
    })),
  });

  // Raw SQL because pgvector's halfvec type isn't in the generated client
  // (same approach as the ingestion pipeline's persist stage).
  const params: unknown[] = [];
  const values = chunks.map(({ id }, i) => {
    const base = i * 3;
    params.push(org.id, id, `[${embeddings[i]!.join(",")}]`);
    return `(gen_random_uuid(), $${base + 1}::uuid, $${base + 2}::uuid, $${base + 3}::halfvec, NOW())`;
  });
  await prisma.$executeRawUnsafe(
    `INSERT INTO embeddings (id, org_id, chunk_id, embedding, created_at) VALUES ${values.join(", ")}`,
    ...params,
  );

  await prisma.document.update({
    where: { id: document.id },
    data: { status: "INDEXED", indexedAt: documentCreatedAt, errorMessage: null },
  });
  step("Document indexed (parts, chunks, embeddings)");

  step(`Creating ${CONVERSATIONS.length} conversations with cited answers`);
  const messageIdByTurn = new Map<string, string>();
  for (const [convIndex, conv] of CONVERSATIONS.entries()) {
    const startedAt = hoursAgo(conv.hoursAgo);
    const turnTime = (i: number) => new Date(startedAt.getTime() + i * 90_000);
    const lastTurnAt = turnTime(conv.turns.length - 1);

    const conversation = await prisma.conversation.create({
      data: {
        orgId: org.id,
        collectionId: collection.id,
        title: conv.title,
        createdByUserId: user.id,
        createdAt: startedAt,
        updatedAt: lastTurnAt,
      },
    });

    let lastUserQuery = "";
    for (const [turnIndex, turn] of conv.turns.entries()) {
      const createdAt = turnTime(turnIndex);
      if (turn.role === "user") {
        lastUserQuery = turn.content;
        const message = await prisma.message.create({
          data: {
            orgId: org.id,
            conversationId: conversation.id,
            role: "USER",
            content: turn.content,
            createdAt,
          },
        });
        messageIdByTurn.set(`${convIndex}:${turnIndex}`, message.id);
        continue;
      }

      const finalChunks = turn.citations.map((key, i) =>
        toRetrievedChunk(
          chunkByAnchor(chunks, key),
          document.id,
          HANDBOOK_FILE_NAME,
          0.93 - i * 0.06,
        ),
      );
      const agentState: AgentState = {
        collectionId: collection.id,
        query: lastUserQuery,
        classify: turn.classify,
        subQueries: turn.subQueries,
        rounds: turn.rounds.map((round) => ({
          query: round.query,
          chunks: round.anchors.map((key, i) =>
            toRetrievedChunk(
              chunkByAnchor(chunks, key),
              document.id,
              HANDBOOK_FILE_NAME,
              0.91 - i * 0.24,
            ),
          ),
        })),
        sufficiency: turn.sufficiency,
        finalChunks,
      };

      const message = await prisma.message.create({
        data: {
          orgId: org.id,
          conversationId: conversation.id,
          role: "ASSISTANT",
          content: turn.content,
          agentState: asJson(agentState),
          createdAt,
        },
      });
      messageIdByTurn.set(`${convIndex}:${turnIndex}`, message.id);

      await prisma.messageCitation.createMany({
        data: finalChunks.map((chunk, i) => ({
          orgId: org.id,
          messageId: message.id,
          chunkId: chunk.chunkId,
          displayIndex: i + 1,
          quote: chunk.text.slice(0, MAX_CITATION_QUOTE_LEN),
        })),
      });

      await prisma.citationAudit.createMany({
        data: turn.audits.map((audit) => ({
          orgId: org.id,
          messageId: message.id,
          displayIndex: audit.displayIndex,
          verdict: audit.verdict,
          reasoning: audit.reasoning,
          confidence: audit.confidence,
          createdAt: new Date(createdAt.getTime() + 20_000),
        })),
      });

      const m = turn.metrics;
      await prisma.messageMetrics.create({
        data: {
          orgId: org.id,
          messageId: message.id,
          classifyMs: m.classifyMs,
          retrievalMs: m.retrievalMs,
          sufficiencyMs: m.sufficiencyMs,
          synthesisMs: m.synthesisMs,
          totalMs: m.classifyMs + m.retrievalMs + m.sufficiencyMs + m.synthesisMs,
          inputTokens: m.inputTokens,
          outputTokens: m.outputTokens,
          chunksRetrieved: m.chunksRetrieved,
          createdAt,
        },
      });
    }
    step(`Conversation '${conv.title}' (${conv.turns.length} turns)`);
  }

  step("Creating comment threads");
  for (const comment of MESSAGE_COMMENTS) {
    const messageId = messageIdByTurn.get(`${comment.conversation}:${comment.turn}`);
    if (!messageId) throw new Error(`No seeded message at ${comment.conversation}:${comment.turn}`);
    const createdAt = hoursAgo(20);
    const created = await prisma.comment.create({
      data: {
        orgId: org.id,
        targetType: "MESSAGE",
        targetId: messageId,
        authorUserId: user.id,
        body: comment.body,
        resolvedAt: comment.resolved ? hoursAgo(2) : null,
        createdAt,
        updatedAt: createdAt,
      },
    });
    for (const [i, reply] of comment.replies.entries()) {
      await prisma.commentReply.create({
        data: {
          orgId: org.id,
          commentId: created.id,
          authorUserId: user.id,
          body: reply,
          createdAt: new Date(createdAt.getTime() + (i + 1) * 300_000),
        },
      });
    }
  }

  const segments = normalized.parts.flatMap((p) => p.segments);
  for (const comment of REGION_COMMENTS) {
    const segment = segments.find((s) => s.text.startsWith(comment.segmentPrefix));
    if (!segment) throw new Error(`No handbook block starts with "${comment.segmentPrefix}"`);
    const createdAt = hoursAgo(40);
    const created = await prisma.comment.create({
      data: {
        orgId: org.id,
        targetType: "DOCUMENT_REGION",
        targetId: document.id,
        location: asJson(segment.location),
        authorUserId: user.id,
        body: comment.body,
        resolvedAt: comment.resolved ? hoursAgo(10) : null,
        createdAt,
        updatedAt: createdAt,
      },
    });
    for (const [i, reply] of comment.replies.entries()) {
      await prisma.commentReply.create({
        data: {
          orgId: org.id,
          commentId: created.id,
          authorUserId: user.id,
          body: reply,
          createdAt: new Date(createdAt.getTime() + (i + 1) * 300_000),
        },
      });
    }
  }
  step(
    `${MESSAGE_COMMENTS.length} message comment(s), ${REGION_COMMENTS.length} region comment(s)`,
  );

  step("Creating pending invite");
  await prisma.invite.create({
    data: {
      orgId: org.id,
      token: nanoid(32),
      email: INVITE_EMAIL,
      role: "MEMBER",
      expiresAt: new Date(Date.now() + 14 * 24 * 60 * 60 * 1000),
      createdByUserId: user.id,
    },
  });
  step(`Invite for ${INVITE_EMAIL} ok`);

  console.log(
    `\n${pc.green(pc.bold("Done."))} Open the app at ${pc.cyan("http://localhost:3000/dashboard")}.\n`,
  );
}

main()
  .then(async () => {
    await prisma.$disconnect();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error(
      `\n${pc.red("Seed failed:")} ${err instanceof Error ? err.message : String(err)}\n`,
    );
    await prisma.$disconnect();
    process.exit(1);
  });
