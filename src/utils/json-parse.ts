// nano-ai: Partial JSON parsing for streamed tool-call arguments
// Handles nested objects, arrays, escaped strings, and incomplete tokens.

export function parseStreamingJson<T = Record<string, unknown>>(
  partial: string | undefined,
): T {
  if (!partial || partial.trim() === "") return {} as T;

  // Fast path: try standard parse first (works for complete JSON)
  try {
    return JSON.parse(partial) as T;
  } catch {
    // Fall through to partial parsing
  }

  // Partial JSON repair: close unclosed structures
  try {
    const repaired = repairPartialJson(partial);
    return JSON.parse(repaired) as T;
  } catch {
    return {} as T;
  }
}

/**
 * Repairs incomplete JSON by stripping trailing incomplete tokens
 * and closing unclosed brackets/braces/strings.
 */
function repairPartialJson(input: string): string {
  let s = input;

  // Walk the string tracking structural state
  const stack: string[] = []; // tracks open delimiters: { [ "
  let i = 0;
  let lastValidEnd = 0; // end position of last complete value or structural char

  while (i < s.length) {
    const ch = s[i];

    if (stack.length > 0 && stack[stack.length - 1] === '"') {
      // Inside a string
      if (ch === '\\') {
        i += 2; // skip escaped char
        continue;
      }
      if (ch === '"') {
        stack.pop();
        lastValidEnd = i + 1;
        i++;
        continue;
      }
      i++;
      continue;
    }

    // Outside strings
    if (ch === '"') {
      stack.push('"');
      i++;
      continue;
    }
    if (ch === '{' || ch === '[') {
      stack.push(ch);
      lastValidEnd = i + 1;
      i++;
      continue;
    }
    if (ch === '}') {
      if (stack.length > 0 && stack[stack.length - 1] === '{') stack.pop();
      lastValidEnd = i + 1;
      i++;
      continue;
    }
    if (ch === ']') {
      if (stack.length > 0 && stack[stack.length - 1] === '[') stack.pop();
      lastValidEnd = i + 1;
      i++;
      continue;
    }
    if (ch === ':' || ch === ',') {
      lastValidEnd = i + 1;
      i++;
      continue;
    }
    // Whitespace, digits, true/false/null literals, etc.
    i++;
    // For completed literals (numbers, booleans, null), update lastValidEnd
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
      continue;
    }
    lastValidEnd = i;
  }

  // If we ended inside an open string, close it
  if (stack.length > 0 && stack[stack.length - 1] === '"') {
    // Truncate any trailing incomplete escape sequence
    if (s.endsWith('\\')) {
      s = s.slice(0, -1);
    }
    s += '"';
    stack.pop();
  }

  // Fill trailing colon (key with no value) before stripping incomplete pairs
  s = s.replace(/:\s*$/, ': null');
  // Strip trailing comma or incomplete key/value
  s = s.replace(/,\s*"[^"]*"?\s*:?\s*$/, "");
  s = s.replace(/,\s*$/, "");

  // Close unclosed structures
  for (let j = stack.length - 1; j >= 0; j--) {
    const open = stack[j];
    if (open === '{') s += '}';
    else if (open === '[') s += ']';
    // Strings already closed above
  }

  return s;
}
