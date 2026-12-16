/**
 * Email templating.
 *
 * JobRight builds the subject/body entirely client-side — there is no API that
 * returns them (verified: clicking "Connect Now" fires only /swan/event/submit).
 * So we own the copy. `referral` reproduces JobRight's wording as the baseline;
 * the other variants are ours.
 */

import { getConfig } from './config.js';

/** Who the messages come from: config/targeting.json -> candidate. */
export function senderProfile() {
  const c = getConfig().candidate;
  return { senderName: c.name, senderEmail: c.email, resumeNote: true };
}

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const P = (...lines) => lines.map((l) => `<p>${l}</p>`).join('<p><br></p>');

export const TEMPLATES = {
  /** JobRight's own wording, reproduced. */
  referral: {
    label: 'Referral request (JobRight wording)',
    subject: (c) => `Seeking Your Advice on ${c.jobTitle} Position at ${c.company}`,
    body: (c) => P(
      `Hi ${esc(c.firstName)},`,
      `I hope you're doing well.`,
      `I came across the ${esc(c.jobTitle)} position at ${esc(c.company)} and believe it aligns perfectly with my skills and experience. I'm highly interested in applying for this role.`,
      c.resumeNote
        ? `Could you share any insights or advice about the role and the team? I've <strong>attached my resume</strong> for your reference and would appreciate it if you could forward it to the hiring team.`
        : `Could you share any insights or advice about the role and the team? I'd be glad to send over my resume if that's helpful.`,
      `Thank you for your time and assistance.`,
      `Best regards,`,
    ) + `<p>${esc(c.senderName)}</p>`,
  },

  /** Shorter, less templated — usually reads better to a recruiter. */
  concise: {
    label: 'Short note (recommended for recruiters)',
    subject: (c) => `${c.jobTitle} at ${c.company} — quick question`,
    body: (c) => P(
      `Hi ${esc(c.firstName)},`,
      `I applied for the <strong>${esc(c.jobTitle)}</strong> role at ${esc(c.company)} and wanted to reach out directly.`,
      `My background lines up closely with what the role calls for, and I'd welcome the chance to talk it through. If you're not the right person for this one, I'd appreciate a pointer to whoever is.`,
      `Happy to send my resume or anything else useful.`,
      `Thanks,`,
    ) + `<p>${esc(c.senderName)}</p>`,
  },

  /** For someone who worked at a company you also worked at. */
  alum: {
    label: 'Former-colleague / alum angle',
    subject: (c) => `Fellow ${c.company} candidate — ${c.jobTitle}`,
    body: (c) => P(
      `Hi ${esc(c.firstName)},`,
      `I noticed we've crossed paths professionally, so I hope you don't mind a direct note.`,
      `I've applied for the <strong>${esc(c.jobTitle)}</strong> role at ${esc(c.company)}. Any read you can share on the team or the hiring bar would be genuinely useful — and if you think it's a fit, a referral would mean a lot.`,
      `Thanks for considering it,`,
    ) + `<p>${esc(c.senderName)}</p>`,
  },
};

/**
 * @param {object} input {firstName, fullName, jobTitle, company, senderName, resumeNote}
 * @param {string} template key of TEMPLATES
 * @returns {{subject:string, bodyHtml:string, bodyText:string, template:string}}
 */
export function render(input, template = 'referral') {
  const t = TEMPLATES[template] || TEMPLATES.referral;
  const ctx = {
    ...senderProfile(),
    ...input,
    firstName: input.firstName || (input.fullName || '').split(/\s+/)[0] || 'there',
    jobTitle: input.jobTitle || 'the role',
    company: input.company || 'your company',
  };
  const bodyHtml = t.body(ctx);
  return {
    template: TEMPLATES[template] ? template : 'referral',
    subject: t.subject(ctx),
    bodyHtml,
    bodyText: htmlToText(bodyHtml),
  };
}

export function htmlToText(html) {
  return String(html)
    .replace(/<p><br><\/p>/g, '')          // spacer paragraphs between real ones
    .replace(/<\/p>\s*<p>/g, '\n\n')       // paragraph break = blank line
    .replace(/<br\s*\/?>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
