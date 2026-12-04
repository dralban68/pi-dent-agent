export function isMcpServerToolName(name: string): boolean {
  return /^mcp__[A-Za-z0-9_]+__[A-Za-z0-9_]+$/.test(name);
}
