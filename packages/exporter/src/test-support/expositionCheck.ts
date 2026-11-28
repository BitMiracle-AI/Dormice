/**
 * A strict-enough reader of the Prometheus text format, for the tests:
 * what this rejects, a scrape target parser would reject too. Lines:
 * `# HELP name text`, `# TYPE name kind`, or `name[{labels}] value` —
 * nothing else, final newline mandatory, no blank lines.
 */
const NAME = '[a-zA-Z_:][a-zA-Z0-9_:]*';
const LABEL = `${NAME}="([^"\\\\]|\\\\.)*"`;
const VALUE = '-?(\\d+(\\.\\d+)?|\\.\\d+)([eE][+-]?\\d+)?';
const SAMPLE_LINE = new RegExp(
  `^${NAME}(\\{${LABEL}(,${LABEL})*\\})? ${VALUE}$`,
);
const METADATA_LINE = new RegExp(
  `^# (HELP ${NAME} .*|TYPE ${NAME} (counter|gauge|histogram|summary|untyped))$`,
);

export function expositionViolations(text: string): string[] {
  const violations: string[] = [];
  if (!text.endsWith('\n')) violations.push('missing final newline');
  const lines = text.split('\n').slice(0, -1);
  lines.forEach((line, index) => {
    if (line === '') {
      violations.push(`line ${index + 1} is empty`);
    } else if (!SAMPLE_LINE.test(line) && !METADATA_LINE.test(line)) {
      violations.push(`line ${index + 1} is not valid text format: ${line}`);
    }
  });
  return violations;
}
