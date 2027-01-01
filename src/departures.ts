/** How long a page waits for this at the most. */
const ANSWER_MS = 4_000;

/** Where the same operator's relayer for other chains says what became of a job. */
export type JobAddress = (job: string) => string;
export const evmJobs =
  (url: string): JobAddress =>
  (job) =>
    `${url}/v1/status/${job}`;
export const solanaJobs =
  (url: string): JobAddress =>
  (job) =>
    `${url}/v1/solana/jobs/${job}`;

/**
 * Whether a swap between chains left through the relayer that the same operator runs for the other chain. Only then does
 * this one keep its last steps: nobody can make it look after accounts that no swap pays into. Throws when that relayer
 * does not answer.
 */
export async function hasDeparted(at: JobAddress, job: string): Promise<boolean> {
  const answer = await fetch(at(job), {
    ...{ signal: AbortSignal.timeout(ANSWER_MS), redirect: 'error' },
  });
  if (answer.status === 404) return false;
  if (!answer.ok) throw new Error(`the other relayer answered ${answer.status}`);
  const said = (await answer.json()) as { status?: unknown; departs?: unknown };
  return said.departs === true && said.status !== 'failed';
}
