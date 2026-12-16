/**
 * MCP tool definitions. Phase 1: read-only views of the pipeline.
 * Later phases add sync, scoring, people, outreach and approval tools here.
 */
import { pipelineStatus, listJobs, getJob, JOB_STATUSES } from '../lib/pipeline.js';

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

export const TOOLS = [
  {
    name: 'pipeline_status',
    title: 'Pipeline status',
    description:
      "One-screen summary of the job search: jobs by pipeline stage and source, people found " +
      '(with email coverage, former colleagues, alumni), outreach by status and how many drafts ' +
      'await approval, the targeting limits, and whether the local dashboard is running.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: READ_ONLY,
    handler: () => pipelineStatus(),
  },
  {
    name: 'jobs_list',
    title: 'List jobs',
    description:
      'List jobs in the pipeline, newest activity first (or best fit first with sort="fit"). ' +
      'Jobs at do-not-target companies are hidden unless include_excluded is true. Returns ' +
      'job_id values to pass to job_get.',
    inputSchema: {
      type: 'object',
      properties: {
        status: {
          description: 'One stage or a list of stages.',
          anyOf: [
            { type: 'string', enum: JOB_STATUSES },
            { type: 'array', items: { type: 'string', enum: JOB_STATUSES } },
          ],
        },
        source: { type: 'string', enum: ['jobright', 'linkedin', 'dice', 'gmail'], description: 'Only jobs listed on this site.' },
        query: { type: 'string', description: 'Substring match on title, company or location.' },
        min_fit_score: { type: 'integer', minimum: 0, maximum: 100 },
        sort: { type: 'string', enum: ['recent', 'fit'], default: 'recent' },
        include_excluded: { type: 'boolean', default: false },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        offset: { type: 'integer', minimum: 0, default: 0 },
      },
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: (args) => listJobs(args),
  },
  {
    name: 'job_get',
    title: 'Get one job',
    description:
      'Everything known about one job: details, every site it is listed on, the people linked ' +
      'to it (insiders, former colleagues, alumni, with email status and exclusion flags), ' +
      'outreach so far, and its event history.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string', description: 'From jobs_list.' } },
      required: ['job_id'],
      additionalProperties: false,
    },
    annotations: READ_ONLY,
    handler: (args) => getJob(args.job_id),
  },
];
