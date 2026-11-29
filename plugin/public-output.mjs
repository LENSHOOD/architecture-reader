// Notify as soon as a complete, public item arrives, even if the rest of the JSON turn is still streaming.
// Only the arrays/object shapes requested by the host are candidates for publication.
const kinds = new Set([
  'nodes',
  'edges',
  'groups',
  'delivery',
  'query',
  'taxonomy',
  'reviews',
  'checks',
]);
export function publicItems(notify) {
  let buffer = '',
    cursor = 0,
    stack = [],
    quoted = false,
    escaped = false;
  let start = -1,
    kind,
    disabled = false;
  function feed(text) {
    if (disabled) return;
    buffer += text;
    if (buffer.length > 512_000) {
      disabled = true;
      return;
    }
    for (; cursor < buffer.length; cursor++) {
      const ch = buffer[cursor];
      if (quoted) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') quoted = false;
        continue;
      }
      if (ch === '"') {
        quoted = true;
        continue;
      }
      if (ch === '{' || ch === '[') {
        if (
          stack.length === 0 &&
          !/^\s*(?:```(?:json)?\s*)?$/iu.test(buffer.slice(0, cursor))
        ) {
          disabled = true;
          return;
        }
        if (stack.length === 1) {
          kind = /"(\w+)"\s*:\s*$/.exec(
            buffer.slice(Math.max(0, cursor - 55), cursor),
          )?.[1];
          if (kind === 'query' && ch === '{') start = cursor;
        }
        if (
          stack.length === 2 &&
          stack[1] === '[' &&
          ch === '{' &&
          kinds.has(kind)
        )
          start = cursor;
        stack.push(ch);
      } else if (ch === ']' || ch === '}') {
        stack.pop();
        if (
          ch === '}' &&
          start >= 0 &&
          (stack.length === 2 || (kind === 'query' && stack.length === 1))
        ) {
          try {
            notify(kind, JSON.parse(buffer.slice(start, cursor + 1)));
          } catch {
            /* The final response is validated separately. */
          }
          start = -1;
        }
      }
    }
  }
  return { feed };
}
