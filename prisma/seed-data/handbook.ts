import type { DocumentLocation } from "@/lib/ingestion/location";
import type {
  NormalizedDocument,
  NormalizedPart,
  TextSegment,
} from "@/lib/ingestion/parsers/types";

import {
  buildPdf,
  fontAscent,
  fontDescent,
  type FontName,
  PAGE_HEIGHT,
  PAGE_WIDTH,
  type PdfPage,
  type TextLine,
  textWidth,
} from "./pdf";

export const HANDBOOK_FILE_NAME = "meridian-labs-employee-handbook-2026.pdf";
export const HANDBOOK_MIME_TYPE = "application/pdf";

type BlockStyle = "title" | "meta" | "heading" | "subheading" | "body";

interface Block {
  style: BlockStyle;
  text: string;
}

const STYLES: Record<
  BlockStyle,
  { font: FontName; size: number; leading: number; spaceBefore: number }
> = {
  title: { font: "bold", size: 22, leading: 28, spaceBefore: 0 },
  meta: { font: "regular", size: 11, leading: 16, spaceBefore: 10 },
  heading: { font: "bold", size: 15, leading: 20, spaceBefore: 26 },
  subheading: { font: "bold", size: 12, leading: 17, spaceBefore: 18 },
  body: { font: "regular", size: 11, leading: 16, spaceBefore: 8 },
};

const MARGIN_X = 72;
const FIRST_BASELINE_Y = PAGE_HEIGHT - 76;
const MAX_TEXT_WIDTH = PAGE_WIDTH - 2 * MARGIN_X;

// The demo corpus. Deliberately dense with concrete, citable facts (numbers,
// deadlines, dollar amounts) so seeded conversations can cite passages that a
// human can verify at a glance in the viewer.
const PAGES: Block[][] = [
  [
    { style: "title", text: "Meridian Labs Employee Handbook" },
    { style: "meta", text: "2026 Edition - Effective January 1, 2026" },
    { style: "heading", text: "Welcome" },
    {
      style: "body",
      text:
        "Welcome to Meridian Labs. This handbook is the single source of truth for " +
        "how we work: how time off accrues, how remote work is supported, how we " +
        "keep customer data safe, and which benefits you can use. Policies here " +
        "apply to all full-time employees in every region unless a local addendum " +
        "says otherwise.",
    },
    { style: "heading", text: "How to use this handbook" },
    {
      style: "body",
      text:
        "Each section is owned by a named team and reviewed quarterly. If anything " +
        "is unclear, ask in #people-ops or email people@meridianlabs.com. Where " +
        "local law is stricter than a policy in this handbook, local law always " +
        "wins.",
    },
    {
      style: "body",
      text:
        "Questions about a specific policy should quote the section name so the " +
        "owning team can respond quickly.",
    },
  ],
  [
    { style: "heading", text: "Time Off" },
    { style: "subheading", text: "Paid time off" },
    {
      style: "body",
      text:
        "Full-time employees receive 15 days of paid time off per year, accruing " +
        "at 1.25 days per month from your start date. Up to 5 unused PTO days roll " +
        "over into the next calendar year; carryover days must be used by March 31 " +
        "or they expire.",
    },
    { style: "subheading", text: "Sick leave" },
    {
      style: "body",
      text:
        "Sick leave is separate from PTO. You receive 10 paid sick days per year, " +
        "available in full on January 1. Sick days do not roll over and are never " +
        "paid out.",
    },
    { style: "subheading", text: "Parental leave" },
    {
      style: "body",
      text:
        "Primary caregivers receive 16 weeks of fully paid parental leave; " +
        "secondary caregivers receive 8 weeks. Leave can be split into two blocks " +
        "within the first 12 months after birth or adoption.",
    },
    { style: "subheading", text: "Company holidays" },
    {
      style: "body",
      text:
        "Meridian Labs observes 11 paid company holidays per year. The holiday " +
        "calendar is published each November for the following year.",
    },
  ],
  [
    { style: "heading", text: "Remote Work and Travel" },
    { style: "subheading", text: "Home office" },
    {
      style: "body",
      text:
        "Meridian Labs is remote-first. New hires receive a one-time home office " +
        "stipend of $500, plus a $50 monthly internet reimbursement. If you prefer " +
        "a coworking space, we cover memberships up to $200 per month instead of " +
        "the internet reimbursement.",
    },
    { style: "subheading", text: "Business travel" },
    {
      style: "body",
      text:
        "All business travel must be booked through TravelPerk. Per diem is $75 " +
        "per day for domestic trips and $110 per day for international trips, " +
        "covering meals and incidentals. Flights over 6 hours may be booked in " +
        "premium economy.",
    },
  ],
  [
    { style: "heading", text: "Security and Devices" },
    { style: "subheading", text: "Device setup" },
    {
      style: "body",
      text:
        "Company laptops must be enrolled in MDM within 7 days of your start " +
        "date. Full-disk encryption and automatic OS updates are mandatory and " +
        "enforced by the MDM profile. Personal devices may not access production " +
        "systems.",
    },
    { style: "subheading", text: "Accounts and access" },
    {
      style: "body",
      text:
        "Two-factor authentication is required on every work account, and all " +
        "credentials must live in the company 1Password vault. Access to customer " +
        "data follows least privilege and is reviewed quarterly.",
    },
    { style: "subheading", text: "Incident reporting" },
    {
      style: "body",
      text:
        "Suspected security incidents, including lost devices and phishing " +
        "attempts, must be reported to security@meridianlabs.com within 24 hours. " +
        "Annual security training is required for all employees and is assigned " +
        "every January.",
    },
  ],
  [
    { style: "heading", text: "Benefits and Perks" },
    { style: "subheading", text: "Health coverage" },
    {
      style: "body",
      text:
        "Meridian Labs pays 100% of medical, dental, and vision premiums for " +
        "employees and 75% for dependents. Coverage starts on your first day; " +
        "there is no waiting period.",
    },
    { style: "subheading", text: "Retirement" },
    {
      style: "body",
      text:
        "The 401(k) plan matches contributions dollar for dollar up to 4% of " +
        "salary, with immediate vesting.",
    },
    { style: "subheading", text: "Growth and wellness" },
    {
      style: "body",
      text:
        "Every employee has a $1,000 annual learning budget for courses, books, " +
        "and conferences, plus a $300 annual wellness allowance. The Employee " +
        "Assistance Program offers confidential counseling at no cost.",
    },
  ],
];

function wrapText(text: string, font: FontName, size: number): string[] {
  const words = text.split(" ");
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current.length === 0 ? word : `${current} ${word}`;
    if (current.length > 0 && textWidth(candidate, font, size) > MAX_TEXT_WIDTH) {
      lines.push(current);
      current = word;
    } else {
      current = candidate;
    }
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

export interface Handbook {
  pdf: Buffer;
  normalized: NormalizedDocument;
}

/**
 * Lays out the fixture into PDF pages and, in the same pass, fabricates the
 * NormalizedDocument the real PDF parser would produce for this file: one
 * segment per block, with char offsets and a PDF-user-space (y-up) bbox that
 * matches where the text was actually placed.
 */
export function buildHandbook(): Handbook {
  const pdfPages: PdfPage[] = [];
  const parts: NormalizedPart[] = [];

  PAGES.forEach((blocks, pageIndex) => {
    const lines: TextLine[] = [];
    const segments: TextSegment[] = [];
    const bodyParts: string[] = [];
    let baseline = FIRST_BASELINE_Y;
    let cursor = 0;

    for (const block of blocks) {
      const style = STYLES[block.style];
      const wrapped = wrapText(block.text, style.font, style.size);

      baseline -= style.spaceBefore;
      const firstBaseline = baseline;
      let maxWidth = 0;
      for (const lineText of wrapped) {
        lines.push({
          x: MARGIN_X,
          y: baseline,
          font: style.font,
          size: style.size,
          text: lineText,
        });
        maxWidth = Math.max(maxWidth, textWidth(lineText, style.font, style.size));
        baseline -= style.leading;
      }
      const lastBaseline = baseline + style.leading;

      const charStart = cursor;
      const charEnd = cursor + block.text.length;
      cursor = charEnd + 1;
      const location: DocumentLocation = {
        kind: "pdf",
        page: pageIndex,
        charStart,
        charEnd,
        bbox: [
          MARGIN_X,
          lastBaseline - fontDescent(style.size),
          MARGIN_X + maxWidth,
          firstBaseline + fontAscent(style.size),
        ],
      };
      segments.push({ text: block.text, location });
      bodyParts.push(block.text);
    }

    pdfPages.push({ lines });
    parts.push({
      index: pageIndex,
      body: bodyParts.join("\n"),
      metadata: {
        kind: "pdf",
        pageNumber: pageIndex + 1,
        width: PAGE_WIDTH,
        height: PAGE_HEIGHT,
        rotation: 0,
      },
      segments,
    });
  });

  return {
    pdf: buildPdf(pdfPages),
    normalized: { format: "PDF", pageCount: parts.length, parts },
  };
}
