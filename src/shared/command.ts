const COMMAND_CONTROL_CHARACTERS = /[\u0000-\u0008\u000a-\u001f\u007f\u2028\u2029]/g;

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
