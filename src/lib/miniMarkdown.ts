// The little Markdown Billy writes (native tools, 1.3.26): headings, bullet and numbered lists,
// code blocks, **bold**, *italic*, `code` and [links](https://…) (https only). Parsed into plain parts that ReplyText renders as
// React elements (never as HTML), so text from Billy or from Cribl data can't inject markup.

export type Inline = { kind: 'text' | 'bold' | 'italic' | 'code'; text: string } | { kind: 'link'; text: string; href: string };
export type Block =
  | { kind: 'p'; parts: Inline[] }
  | { kind: 'h'; parts: Inline[] }
  | { kind: 'ul' | 'ol'; items: Inline[][] }
  | { kind: 'code'; text: string };

export function inline(text: string): Inline[] {
  const out: Inline[] = [];
  const re = /(\[[^\]\n]+\]\(https:\/\/[^)\s]+\)|\*\*[^*\n]+\*\*|`[^`\n]+`|(?<![*\w])\*[^*\n]+\*(?![*\w]))/g;
  let at = 0;
  for (const m of text.matchAll(re)) {
    if (m.index! > at) out.push({ kind: 'text', text: text.slice(at, m.index) });
    const t = m[0];
    const link = /^\[([^\]]+)\]\((https:\/\/[^)\s]+)\)$/.exec(t);
    if (link) out.push({ kind: 'link', text: link[1], href: link[2] });
    else out.push(t.startsWith('**') ? { kind: 'bold', text: t.slice(2, -2) } : t.startsWith('`') ? { kind: 'code', text: t.slice(1, -1) } : { kind: 'italic', text: t.slice(1, -1) });
    at = m.index! + t.length;
  }
  if (at < text.length) out.push({ kind: 'text', text: text.slice(at) });
  return out;
}

export function blocks(text: string): Block[] {
  const out: Block[] = [];
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let para: string[] = [];
  const flush = () => {
    if (para.length) out.push({ kind: 'p', parts: inline(para.join(' ')) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const code: string[] = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) {
        if (/```\s*$/.test(lines[i])) {
          code.push(lines[i].replace(/```\s*$/, ''));
          break;
        }
        code.push(lines[i]);
      }
      out.push({ kind: 'code', text: code.join('\n') });
      continue;
    }
    const h = /^\s*#{1,6}\s+(.*)$/.exec(line);
    const ul = /^\s*[-*•]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (h) {
      flush();
      out.push({ kind: 'h', parts: inline(h[1].trim()) });
    } else if (ul || ol) {
      flush();
      const kind = ul ? 'ul' : 'ol';
      const last = out[out.length - 1];
      const item = inline((ul ?? ol)![1].trim());
      if (last && last.kind === kind) last.items.push(item);
      else out.push({ kind, items: [item] });
    } else if (!line.trim()) flush();
    else para.push(line.trim());
  }
  flush();
  return out;
}
