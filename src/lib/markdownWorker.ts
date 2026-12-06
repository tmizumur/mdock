import { type MarkdownPart, hasMath, loadParserMath, markdownHeadings, mathReady, parseMarkdownChunks } from "./markdownParser";

export const LONG_MARKDOWN_MIN = 100_000;

export type MarkdownJob =
  | { kind: "preview"; source: string; path: string; mathColor?: string }
  | { kind: "headings"; source: string };

export type ParsedChunk = { key: string; parts: MarkdownPart[] };

export type MarkdownResult =
  | { kind: "preview"; chunks: ParsedChunk[]; math: boolean }
  | { kind: "headings"; headings: ReturnType<typeof markdownHeadings> };

export type MarkdownRequest = { id: number; job: MarkdownJob };
export type MarkdownResponse = { id: number } & (
  | (Extract<MarkdownResult, { kind: "preview" }> & { reuse: number })
  | Extract<MarkdownResult, { kind: "headings" }>
  | { kind: "error" }
);

export function createMarkdownProcessor() {
  let previous: string[] = [];
  return async ({ id, job }: MarkdownRequest): Promise<MarkdownResponse> => {
    if (!mathReady() && hasMath(job.source)) await loadParserMath(job.kind === "preview" ? job.mathColor ?? "" : "");
    if (job.kind === "headings") return { id, kind: job.kind, headings: markdownHeadings(job.source) };
    const chunks = parseMarkdownChunks(job.source, job.path);
    let reuse = 0;
    while (reuse < chunks.length && chunks[reuse].key === previous[reuse]) reuse++;
    previous = chunks.map((chunk) => chunk.key);
    return {
      id, kind: "preview", math: mathReady(), reuse,
      chunks: chunks.slice(reuse).map((chunk) => ({ key: chunk.key, parts: chunk.parts() })),
    };
  };
}
