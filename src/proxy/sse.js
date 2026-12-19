export function createSseParser({ fatal = false } = {}) {
  const decoder = new TextDecoder("utf-8", { fatal });
  const fragments = [];
  let skipLf = false;
  let data = [];
  let event = "";

  return function* parse(chunk) {
    const text = chunk === undefined ? decoder.decode() + "\n\n" : decoder.decode(chunk, { stream: true });
    if (!text) return;
    let start = skipLf && text[0] === "\n" ? 1 : 0;
    skipLf = text.endsWith("\r");
    const newline = /\r\n?|\n/g;
    newline.lastIndex = start;
    let boundary;
    while ((boundary = newline.exec(text))) {
      let line = text.slice(start, boundary.index);
      start = newline.lastIndex;
      if (fragments.length) {
        fragments.push(line);
        line = fragments.join("");
        fragments.length = 0;
      }
      if (!line) {
        if (data.length || event === "error") yield { event, data: data.join("\n") };
        data = [];
        event = "";
        continue;
      }
      const colon = line.indexOf(":");
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
      if (field === "data") data.push(value);
      else if (field === "event") event = value;
    }
    if (start < text.length) fragments.push(text.slice(start));
  };
}
