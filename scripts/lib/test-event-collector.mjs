export default async function* collectTestEvents(source) {
  let count = 0;
  for await (const ev of source) {
    if (ev?.type === "test:pass" || ev?.type === "test:fail" || ev?.type === "test:skip" || ev?.type === "test:todo") {
      if ((ev.data?.nesting ?? 0) !== 0) continue;
      count += 1;
      const data = ev.data ?? {};
      const skip = ev.type === "test:skip" || data.skip === true || typeof data.skip === "string";
      const todo = ev.type === "test:todo" || data.todo === true || typeof data.todo === "string";
      yield `${JSON.stringify({ t: ev.type, name: String(data.name ?? ""), file: String(data.file ?? ""), ok: ev.type !== "test:fail", skip, todo })}\n`;
    }
  }
  yield `${JSON.stringify({ end: true, count })}\n`;
}
