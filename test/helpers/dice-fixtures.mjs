/* Dice RSC payloads shaped like the real ones (docs/DICE-API.md), for tests. */

export const job = (guid, title, company, extra = {}) => ({
  id: `id-${guid}`, guid, title, summary: `${title} summary`, postedDate: '2026-12-14T15:07:22Z',
  jobLocation: { city: 'Seattle', region: 'WA', displayName: 'Seattle, Washington, USA' },
  detailsPageUrl: `https://www.dice.com/job-detail/${guid}`, salary: '$70 - $80/hr', companyName: company,
  employmentType: 'Contract', employerType: 'Recruiter', easyApply: true, workplaceTypes: ['Hybrid'], isRemote: false,
  ...extra,
});

export function searchRsc(jobs) {
  const list = { data: jobs, meta: { currentPage: 1, pageCount: 1, pageSize: 30, totalResults: jobs.length } };
  return `0:{"P":null}\n5:["$","$L31",null,{"jobList":${JSON.stringify(list)}}]\n`;
}

export function detailRsc({
  email = 'rshah@northwind.example', type = 'APPLY_TO_EMAIL', url = null, recruiter = { id: 'r-1', first: 'Ravi', last: 'Shah', company: 'Northwind Consulting' },
  types = ['CONTRACT_W2'], html = '<p>Client: Microsoft</p><p>AWS, Terraform, Kubernetes, Helm, Python, SRE on-call, observability.</p>',
} = {}) {
  const rec = recruiter
    ? JSON.stringify({ id: recruiter.id, firstName: recruiter.first, lastName: recruiter.last, jobTitle: 'Recruiter', company: { name: recruiter.company }, fullName: `${recruiter.first} ${recruiter.last}` })
    : 'null';
  return [
    `a5:["$","div",null,{"recruiterId":"x","initialData":${rec}}]`,
    `b0:["$","div",null,{"applicationDetail":{"type":"${type}","url":${url ? JSON.stringify(url) : 'null'},"email":${email ? `"${email}"` : 'null'},"ccEmail":null},"employmentDetail":${types.length ? JSON.stringify({ contract: { types, term: '12 Months' } }) : 'null'},"skills":["AWS","Terraform"]}]`,
    'c1:["$","div",null,{"dangerouslySetInnerHTML":{"__html":"$9a"}}]',
    `9a:T${Buffer.byteLength(html, 'utf8').toString(16)},${html}d0:["$","p",null,{}]`,
    '',
  ].join('\n');
}

/** A recruiter profile page listing their posts. */
export function recruiterRsc(posts) {
  return `7:["$","div",null,{"initialMyJobsData":{},"jobs":${JSON.stringify(posts)},"meta":{"totalResults":${posts.length},"pageCount":1}}]\n`;
}
