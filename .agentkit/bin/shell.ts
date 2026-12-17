// Managed by agentkit. Do not edit.
// Split a shell command into simple commands of words, for the dependency guard. Quotes group words; operators
// separate commands; redirections and their targets are dropped; heredoc bodies are data unless the command
// that reads them is a shell. Not a full shell parser: substitutions, functions and eval are not followed.

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const WRAPPERS = new Set(['sudo', 'env', 'time', 'command', 'exec', 'nice', 'nohup']);

// The program after wrappers and VAR=value assignments.
export function program(words: string[]): string[] {
  let w = words;
  while (w.length && (WRAPPERS.has(w[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0]))) w = w.slice(1);
  return w;
}

const readsShell = (words: string[]) => {
  const cmd = program(words)[0];
  return cmd !== undefined && SHELLS.has(cmd.slice(cmd.lastIndexOf('/') + 1));
};

const BREAK = new Set([' ', '\t', '\n', ';', '&', '|', '(', ')', '`', '<', '>']);

// One word starting at `i`: quotes and backslashes as in the main loop. Returns the text and the next index.
function readWord(src: string, start: number): { text: string; end: number; quoted: boolean } {
  let i = start;
  while (src[i] === ' ' || src[i] === '\t') i++;
  let text = '';
  let quoted = false;
  for (; i < src.length && !BREAK.has(src[i]); i++) {
    const c = src[i];
    if (c === "'") {
      const j = src.indexOf("'", i + 1);
      text += src.slice(i + 1, j < 0 ? src.length : j);
      quoted = true;
      i = j < 0 ? src.length : j;
    } else if (c === '"') {
      quoted = true;
      for (i++; i < src.length && src[i] !== '"'; i++) {
        if (src[i] === '\\' && i + 1 < src.length) i++;
        text += src[i];
      }
    } else if (c === '\\' && i + 1 < src.length) {
      text += src[++i];
    } else text += c;
  }
  return { text, end: i, quoted };
}

interface Heredoc {
  delim: string;
  strip: boolean; // <<- removes leading tabs
  pipeline: string[][]; // the pipeline of the command that owns it, filled in until the pipeline ends
}

export function commands(src: string): string[][] {
  const out: string[][] = [];
  let words: string[] = [];
  let word = '';
  let inWord = false;
  let heredocs: Heredoc[] = [];
  const strings: Array<{ text: string; pipeline: string[][] }> = [];
  // Commands joined by single pipes. A heredoc fed to any command of a pipeline that contains a shell can
  // reach that shell (cat <<EOF | sh), so its body is read as commands.
  let pipeline: string[][] = [];
  const endWord = () => {
    if (inWord) words.push(word);
    word = '';
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) {
      out.push(words);
      pipeline.push(words);
    }
    words = [];
  };
  const endPipeline = () => {
    endCmd();
    pipeline = [];
  };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || (c === '\\' && i + 1 < src.length && src[i + 1] !== '\n')) {
      const w = readWord(src, i);
      // readWord stops at the first unquoted break; continue the current word with what it read.
      word += w.text;
      inWord = true;
      i = w.end - 1;
    } else if (c === '#' && !inWord) {
      while (i + 1 < src.length && src[i + 1] !== '\n') i++;
    } else if (c === '>' || c === '<' || (c === '&' && src[i + 1] === '>')) {
      // An all-digit word right before the operator is a file descriptor, not an argument.
      if (inWord && /^\d+$/.test(word)) {
        word = '';
        inWord = false;
      } else endWord();
      let op = '';
      while (i < src.length && /[<>&|-]/.test(src[i]) && op.length < 3) {
        if (src[i] === '-' && !op.startsWith('<<')) break;
        if (src[i] === '|' && op !== '>') break;
        if (src[i] === '&' && op !== '' && op !== '>' && op !== '<') break;
        op += src[i++];
      }
      const target = readWord(src, i);
      i = target.end - 1;
      if (op === '<<' || op === '<<-') heredocs.push({ delim: target.text, strip: op === '<<-', pipeline });
      else if (op === '<<<') strings.push({ text: target.text, pipeline });
    } else if (c === '\n') {
      endCmd();
      pipeline = []; // a heredoc keeps its own reference to the pipeline that just ended
      for (const h of heredocs) {
        const body: string[] = [];
        let j = i + 1;
        for (;;) {
          const nl = src.indexOf('\n', j);
          const line = src.slice(j, nl < 0 ? src.length : nl);
          j = nl < 0 ? src.length : nl + 1;
          if ((h.strip ? line.replace(/^\t+/, '') : line) === h.delim || nl < 0) {
            if ((h.strip ? line.replace(/^\t+/, '') : line) !== h.delim) body.push(line);
            break;
          }
          body.push(h.strip ? line.replace(/^\t+/, '') : line);
        }
        if (h.pipeline.some(readsShell)) out.push(...commands(body.join('\n')));
        i = j - 1;
      }
      heredocs = [];
    } else if (c === '|' && src[i + 1] !== '|') {
      endCmd(); // the pipeline continues
      if (src[i + 1] === '&') i++;
    } else if (c === '|' || c === ';' || c === '&' || c === '(' || c === ')' || c === '`') {
      if (c === '|') i++; // ||
      endPipeline();
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\\' && src[i + 1] === '\n') {
      i++; // line continuation
    } else {
      word += c;
      inWord = true;
    }
  }
  endCmd();
  for (const s of strings) if (s.pipeline.some(readsShell)) out.push(...commands(s.text));
  return out;
}
