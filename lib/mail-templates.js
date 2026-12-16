/**
 * Emails for Dice posts. Every fact about the candidate comes from config
 * (mail.pitch, candidate.name, mail.signature), written from the résumé; the
 * code adds only job facts. Skills are only named when the job asks for them
 * AND they are on the résumé (config mail.claim_skills).
 *
 * mail.pitch:
 *   role            "Cloud Engineer" (subject line)
 *   intro           person email: who you are, one or two sentences
 *   intro_short     ATS email: the same, plainer
 *   credential      "AWS Certified DevOps Engineer - Professional" (optional)
 *   default_skills  the skills sentence when the job names fewer than 2 of yours
 *   status          person email, e.g. "I'm a U.S. citizen (no sponsorship needed)"
 *   status_short    ATS email, e.g. "U.S. citizen, no sponsorship required"
 *   notice          "two weeks' notice"
 *
 * Two templates:
 *   dice_person  a named recruiter's own inbox: short, personal, asks for a call
 *   dice_ats     an ATS/shared inbox (ceipal, jobs@): a plain application
 */

const SKILL_LABEL = {
  aws: 'AWS', oci: 'OCI', 'oracle cloud': 'Oracle Cloud', azure: 'Azure', gcp: 'GCP', terraform: 'Terraform',
  kubernetes: 'Kubernetes', eks: 'EKS', oke: 'OKE', docker: 'Docker', containers: 'containers', jenkins: 'Jenkins',
  'ci/cd': 'CI/CD', ansible: 'Ansible', puppet: 'Puppet', chef: 'Chef', python: 'Python', bash: 'Bash',
  shell: 'shell scripting', powershell: 'PowerShell', linux: 'Linux', git: 'Git', iam: 'IAM', vault: 'Vault',
  networking: 'networking', 'tcp/ip': 'TCP/IP', vpn: 'VPN', 'load balancer': 'load balancing', cloudwatch: 'CloudWatch',
  splunk: 'Splunk', observability: 'observability', monitoring: 'monitoring', sre: 'SRE practices', slo: 'SLOs',
  incident: 'incident response', 'on-call': 'on-call', automation: 'automation', 'infrastructure as code': 'infrastructure as code',
  iac: 'infrastructure as code', serverless: 'serverless', ecs: 'ECS', fargate: 'Fargate', llm: 'LLM agents', rag: 'RAG',
  mcp: 'MCP', 'ai agents': 'AI agents', mlops: 'MLOps', sql: 'SQL', mysql: 'MySQL',
};

// Strongest first: these are what the résumé leads with.
const PRIORITY = ['terraform', 'kubernetes', 'aws', 'llm', 'mcp', 'rag', 'python', 'sre', 'observability', 'ci/cd',
  'docker', 'oci', 'azure', 'gcp', 'mlops', 'ai agents', 'ansible', 'linux', 'iam', 'vault', 'eks', 'jenkins',
  'incident', 'on-call', 'slo', 'splunk', 'cloudwatch', 'bash', 'networking', 'infrastructure as code', 'iac', 'sql'];
// Don't name two skills that say the same thing.
const SAME = [['iac', 'infrastructure as code'], ['oci', 'oracle cloud', 'oke'], ['kubernetes', 'eks', 'oke'], ['docker', 'containers'],
  ['bash', 'shell'], ['monitoring', 'observability'], ['sql', 'mysql'], ['llm', 'ai agents']];

/** Up to `n` skills the job wants that are also on the résumé, strongest first, as display names. */
export function pitchSkills(matched = [], claimable = [], n = 3) {
  const ok = new Set(claimable.map((s) => s.toLowerCase()));
  const have = matched.map((s) => s.toLowerCase()).filter((s) => ok.has(s) && SKILL_LABEL[s]);
  have.sort((a, b) => (PRIORITY.indexOf(a) + 1 || 99) - (PRIORITY.indexOf(b) + 1 || 99));
  const out = [];
  for (const s of have) {
    if (out.some((o) => SAME.some((g) => g.includes(o) && g.includes(s)))) continue;
    out.push(s);
    if (out.length === n) break;
  }
  return out.map((s) => SKILL_LABEL[s]);
}

const list = (xs) => (xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

/** "MICROSOFT" -> "Microsoft"; leaves "AT&T", "IBM" alone. */
export function tidyName(s) {
  if (!s) return s;
  const t = String(s).trim();
  return /^[A-Z\s]{6,}$/.test(t) ? t.toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase()) : t;
}

/**
 * A posting title without the location/work-mode tail Dice posters add:
 * "Kafka Platform Engineer at Seattle, WA - Onsite" -> "Kafka Platform Engineer",
 * "Cloud & AI Security Engineer(W2)" -> "Cloud & AI Security Engineer".
 */
export function cleanTitle(t) {
  let s = String(t || '').replace(/\s+/g, ' ').trim();
  const before = s;
  s = s.replace(/\s+(?:at|in|@)\s+[A-Z][A-Za-z .'-]+,\s*[A-Z]{2}\b.*$/, '')
    .replace(/\s*[-–|:,]\s*(?:\(?\s*)?(?:100%\s*)?(?:remote|hybrid|on-?site|onsite|local(?:s)? only|w2(?: only)?|c2c|contract|full[- ]?time|long[- ]?term)\b.*$/i, '')
    .replace(/\s*\((?:[^)]*\b(?:remote|hybrid|on-?site|onsite|w2|c2c|local|contract|full[- ]?time)\b[^)]*)\)\s*$/i, '')
    .replace(/[\s\-–|:,]+$/, '')
    .trim();
  return s.length >= 4 ? s : before;
}

export function firstName(s) {
  const f = String(s || '').trim().split(/\s+/)[0] || '';
  if (!/^[A-Za-z][A-Za-z'-]{1,}$/.test(f) || /^(batch|user|admin|hr|team|recruiter|recruiting|talent|jobs?)$/i.test(f)) return '';
  return f[0].toUpperCase() + f.slice(1).toLowerCase();
}

function terms(w2) {
  if (w2 === 'yes') return 'open to W2 contract';
  if (w2 === 'fulltime') return 'looking for a full-time role';
  return 'open to W2 contract or full-time';
}

function city(location, workplace) {
  if (/remote/i.test(workplace || '') && !/hybrid|on-?site/i.test(workplace || '')) return 'Remote';
  return String(location || '').split(',')[0].trim();
}

/**
 * @param job  a sheet row (dice-store shape): title, endClient, location, workplace, relocation, w2, matchedSkills, emailKind, recruiterFirst/recruiter
 * @param me   { name, email, claimSkills[], signature[], pitch{} }
 * @returns {{ template, subject, text, toName }}
 */
export function composeDice(job, me) {
  const p = me.pitch || {};
  const first = firstName(job.recruiterFirst || job.recruiter);
  const skills = pitchSkills(job.matchedSkills, me.claimSkills);
  const skillLine = skills.length >= 2
    ? `The role's focus on ${list(skills)} matches what I do day to day.`
    : (p.default_skills || '');
  const client = job.endClient ? ` for ${tidyName(job.endClient)}` : '';
  const sig = (me.signature && me.signature.length ? me.signature : [me.name, me.email]).join('\n');
  const title = cleanTitle(job.title) || 'the role';
  const move = job.relocation || null;
  const role = p.role ? `, ${p.role}` : '';
  const notice = p.notice ? `available with ${p.notice}` : 'available soon';
  const sentence = (...parts) => parts.filter(Boolean).join(' ');

  if (job.emailKind === 'person') {
    const about = sentence(p.intro, skillLine, p.credential ? `I'm also ${p.credential}.` : '');
    return {
      template: 'dice_person',
      toName: job.recruiter || null,
      subject: `${title} - ${me.name}${role}`,
      text: [
        `Hi ${first || 'there'},`,
        '',
        sentence(`I came across your ${title} opening on Dice${client} and would like to be considered.`, about),
        '',
        `${p.status ? `${p.status}, ` : "I'm "}${terms(job.w2)}, and ${notice}.${move ? ` I'm happy to relocate to ${move}.` : ''} My resume is attached.`,
        '',
        'Is the role still open, and would you have time for a quick call this week?',
        '',
        'Thanks,',
        sig,
      ].join('\n'),
    };
  }

  const where = city(job.location, job.workplace);
  const about = sentence(p.intro_short || p.intro, skillLine, p.credential ? `${p.credential}.` : '');
  return {
    template: 'dice_ats',
    toName: null,
    subject: `Application: ${title} - ${me.name}`,
    text: [
      first ? `Hello ${first},` : 'Hello,',
      '',
      `Please accept my application for the ${title} position${where ? ` (${where})` : ''} posted on Dice. My resume is attached.`,
      ...(about ? ['', about] : []),
      '',
      `${[p.status_short, terms(job.w2), notice].filter(Boolean).join('; ')}${move ? `; happy to relocate to ${move}` : ''}.`.replace(/^./, (c) => c.toUpperCase()),
      '',
      'Best regards,',
      sig,
    ].join('\n'),
  };
}

/* ------------------------------------------------------------ referrals */

const NOT_A_REFERRER = /product manager|program manager|project manager|account (executive|manager)|\bsales\b|marketing|customer success|assistant|\bintern\b|student|retired|freelance/;
const TECH = /engineer|engineering|\btech\b|\bsre\b|reliability|devops|platform|infrastructure|cloud|systems|software|security|developer|architect|network|\bit\b|technology|technical|\bdata\b|operations|kubernetes/;

/** What kind of referrer someone is, from their LinkedIn title: recruiter, manager, peer or other. */
export function roleOf(title) {
  const t = String(title || '').toLowerCase();
  if (/recruit|talent|sourc(er|ing)|staffing/.test(t)) return 'recruiter';
  if (NOT_A_REFERRER.test(t)) return 'other';
  if (/\b(manager|director|head|vp|vice president|chief|cto|cio|lead)\b/.test(t) && TECH.test(t)) return 'manager';
  if (TECH.test(t)) return 'peer';
  return 'other';
}

/** "Oracle India Pvt. Ltd" -> "Oracle", "Acme, Inc." -> "Acme": how people say where they worked. */
export function shortCompany(s) {
  let t = String(s || '').trim();
  if (/^oracle\b/i.test(t)) return 'Oracle';
  t = t.replace(/,?\s+(india|china|japan|uk|usa|us|america|canada|germany|singapore)?\s*(pvt\.?|private)?\s*(ltd\.?|limited|inc\.?|llc|corp\.?|corporation|gmbh)$/i, '').trim();
  return t || String(s || '').trim();
}

/**
 * Openers may claim only what is on your resume: candidate.on_resume lists the
 * employers and schools ({ employers: [], schools: [], short: { name: abbr } }).
 * JobRight's profile can know older employers you leave off the resume, and
 * those are never claimed.
 */
const words = (s) => ` ${String(s || '').toLowerCase().replace(/\./g, '').replace(/[^a-z0-9&]+/g, ' ').trim()} `;
// Employers match from the start of the name ("Acme" fits "Acme Cloud", not "The Acme Store");
// schools match as whole words anywhere.
const startsWithName = (w, names = []) => names.some((n) => words(n).trim() && words(w).startsWith(words(n)));
const hasName = (w, names = []) => names.some((n) => words(n).trim() && words(w).includes(words(n)));
export function sharedOnResume(person, onResume = {}) {
  const w = String(person.shared_with || '').trim();
  if (!w) return false;
  if (person.bucket === 'previous_company') return startsWithName(shortCompany(w), onResume.employers);
  if (person.bucket === 'school') return hasName(w, onResume.schools);
  return false;
}

/** What to call a shared school in a short line: its abbreviation from on_resume.short, else its name. */
export function schoolShort(w, onResume = {}) {
  const hit = Object.entries(onResume.short || {}).find(([name]) => hasName(w, [name]));
  return hit ? hit[1] : w;
}

/** The opener for what you share with them, only when JobRight says so and it is on the resume. */
function sharedLine(person, onResume) {
  const w = person.bucket === 'previous_company' ? shortCompany(person.shared_with) : String(person.shared_with || '').trim();
  if (!w || !sharedOnResume(person, onResume)) return '';
  if (person.bucket === 'school') return `I'm a fellow ${w} alum, so I hoped you wouldn't mind a note.`;
  if (person.bucket === 'previous_company') return `I noticed we've both worked at ${w}, so I hoped you wouldn't mind a note.`;
  return '';
}

function sharedSubject(person, onResume) {
  const w = person.bucket === 'previous_company' ? shortCompany(person.shared_with) : String(person.shared_with || '').trim();
  if (!w || !sharedOnResume(person, onResume)) return '';
  if (person.bucket === 'school') return `Fellow ${schoolShort(w, onResume)} alum`;
  if (person.bucket === 'previous_company') return `Fellow ex-${w}`;
  return '';
}

/**
 * A referral ask to someone who works where you just applied.
 * @param person { first_name, full_name, job_title, bucket, shared_with }
 * @param job    { title, company, url, matchedSkills[] }
 * @param me     { name, email, claimSkills[], signature[], pitch{}, onResume{} }
 * @returns {{ template, subject, text, toName }}
 */
export function composeReferral(person, job, me) {
  const p = me.pitch || {};
  const first = firstName(person.first_name || person.full_name);
  const title = cleanTitle(job.title) || 'an open role';
  const company = shortCompany(tidyName(job.company)) || 'your company';
  const sig = (me.signature && me.signature.length ? me.signature : [me.name, me.email]).join('\n');
  const skills = pitchSkills(job.matchedSkills || [], me.claimSkills || []);
  const skillLine = skills.length >= 2 ? `The role's focus on ${list(skills)} matches what I do day to day.` : (p.default_skills || '');
  const about = [p.intro, skillLine].filter(Boolean).join(' ');
  const link = job.url ? [job.url, ''] : [];
  const shared = sharedLine(person, me.onResume);
  const tag = sharedSubject(person, me.onResume);
  const role = roleOf(person.job_title);
  const hi = `Hi ${first || 'there'},`;
  const sentence = (...parts) => parts.filter(Boolean).join(' ');

  if (role === 'recruiter') {
    const notice = p.notice ? `available with ${p.notice}` : 'available soon';
    return {
      template: 'referral_recruiter',
      toName: person.full_name || null,
      subject: tag ? `${tag} - ${title} application` : `${title} application - ${me.name}`,
      text: [
        hi, '',
        sentence(shared, `I just applied for the ${title} role at ${company} and wanted to reach out directly.`),
        ...link,
        about, '',
        `${p.status ? `${p.status}, and ` : "I'm "}${notice}. My resume is attached.`, '',
        'Could you take a look at my application, or point me to the recruiter handling this role?', '',
        'Thanks,', sig,
      ].join('\n'),
    };
  }

  if (role === 'manager') {
    return {
      template: 'referral_manager',
      toName: person.full_name || null,
      subject: tag ? `${tag} - ${title} at ${company}` : `${title} at ${company} - ${me.name}`,
      text: [
        hi, '',
        sentence(shared, `I just applied for the ${title} role at ${company} and thought you might know the team that's hiring for it.`),
        ...link,
        about, '',
        "If it looks like a fit, I'd be grateful for a referral or a quick introduction to the hiring manager. My resume is attached.", '',
        'Thanks,', sig,
      ].join('\n'),
    };
  }

  return {
    template: 'referral_peer',
    toName: person.full_name || null,
    subject: tag ? `${tag} - ${title} at ${company}` : `Referral for ${title} at ${company}?`,
    text: [
      hi, '',
      sentence(shared, `I just applied for the ${title} role at ${company} and wanted to ask whether you'd be open to referring me.`),
      ...link,
      about, '',
      "My resume is attached, and I'm happy to send anything that makes a referral easier. If it's not something you can do, no worries at all.", '',
      'Thanks,', sig,
    ].join('\n'),
  };
}
