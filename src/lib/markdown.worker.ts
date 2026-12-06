import { createMarkdownProcessor, type MarkdownRequest, type MarkdownResponse } from "./markdownWorker";

const processMarkdown = createMarkdownProcessor();

self.onmessage = async (event: MessageEvent<MarkdownRequest>) => {
  try {
    self.postMessage(await processMarkdown(event.data));
  } catch {
    self.postMessage({ id: event.data.id, kind: "error" } satisfies MarkdownResponse);
  }
};
