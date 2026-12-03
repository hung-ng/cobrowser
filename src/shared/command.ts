const COMMAND_CONTROL_CHARACTERS = /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/g;

export function splitCommandArgs(argv: readonly string[]): { args: string[]; literal: string[] } {
  const separator = argv.indexOf('--');
  return separator < 0
    ? { args: [...argv], literal: [] }
    : { args: argv.slice(0, separator), literal: argv.slice(separator + 1) };
}

export function takeFlag(args: string[], name: string): string | undefined {
  const i = args.findIndex((arg) => arg === name || arg.startsWith(`${name}=`));
  if (i < 0) return undefined;
  const separate = args[i] === name;
  const value = separate ? args[i + 1] : args[i].slice(name.length + 1);
  if (!value || (separate && value.startsWith('--')))
    throw Object.assign(new Error(`Use ${name} with a value.`), { code: 'BAD_REQUEST' });
  args.splice(i, separate ? 2 : 1);
  return value;
}

export function hasFlag(args: string[], name: string): boolean {
  const i = args.indexOf(name);
  if (i < 0) return false;
  args.splice(i, 1);
  return true;
}

export function parseMaxChars(value: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 1)
    throw Object.assign(new Error('Use a positive character limit such as 20000.'), {
      code: 'BAD_REQUEST',
    });
  return result;
}

export function shellCommandArg(value: unknown): string {
  const text = String(value).replace(COMMAND_CONTROL_CHARACTERS, ' ');
  if (/^[a-zA-Z0-9._/:=-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", "'\\''")}'`;
}

export function shellCommandTextArgs(value: string, jsonOption: string): string[] {
  if (value.search(COMMAND_CONTROL_CHARACTERS) === -1 && !/[\ud800-\udfff]/u.test(value))
    return ['--', shellCommandArg(value)];
  const encoded = JSON.stringify(value).replace(
    COMMAND_CONTROL_CHARACTERS,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  return [`${jsonOption}=${shellCommandArg(encoded)}`];
}
