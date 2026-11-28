export interface SseEvent {
  type: string;
  data: unknown;
  rawData: string;
}

export class SseParser {
  private buffer = "";

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const blocks = this.buffer.split(/\r?\n\r?\n/);
    this.buffer = blocks.pop() ?? "";
    return blocks.flatMap(parseBlock);
  }

  finish(): SseEvent[] {
    const block = this.buffer;
    this.buffer = "";
    return block.trim() ? parseBlock(block) : [];
  }
}

export interface ConsumeSseOptions {
  /**
   * 읽기를 조용히 멈추는 신호. fetch에 건 signal과 달리 아무것도 reject하지 않는다 —
   * 스트림을 cancel해 대기 중인 read가 정상 종료(done)로 끝나고, 함수는 예외 없이 돌아온다.
   * 화면이 내려갈 때처럼 "그만 읽기"만 필요한 곳에서 쓴다(fetch abort는 AbortError를 남긴다).
   */
  stopSignal?: AbortSignal;
}

export async function consumeSseResponse(
  response: Response,
  onEvent: (event: SseEvent) => void | boolean | Promise<void | boolean>,
  options: ConsumeSseOptions = {}
): Promise<void> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("응답 스트림을 열 수 없습니다.");
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const { stopSignal } = options;
  const stop = () => { void reader.cancel().catch(() => {}); };
  if (stopSignal?.aborted) stop();
  else stopSignal?.addEventListener("abort", stop, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (stopSignal?.aborted) return;
      if (done) break;
      const events = parser.push(decoder.decode(value, { stream: true }));
      for (const event of events) {
        if (await onEvent(event) === false) {
          await reader.cancel().catch(() => {});
          return;
        }
        if (stopSignal?.aborted) return;
      }
    }
    for (const event of parser.push(decoder.decode())) {
      if (await onEvent(event) === false) return;
    }
    for (const event of parser.finish()) {
      if (await onEvent(event) === false) return;
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    stopSignal?.removeEventListener("abort", stop);
    reader.releaseLock();
  }
}

function parseBlock(block: string): SseEvent[] {
  let type = "message";
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("event:")) type = line.slice(6).trim() || "message";
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (dataLines.length === 0) return [];
  const rawData = dataLines.join("\n");
  let data: unknown = rawData;
  try {
    data = JSON.parse(rawData);
  } catch {
    // JSON이 아닌 표준 SSE data도 원문으로 전달한다.
  }
  return [{ type, data, rawData }];
}
