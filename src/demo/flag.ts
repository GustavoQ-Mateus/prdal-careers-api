export function demoGrafoLigado(env: Record<string, string | undefined> = process.env): boolean {
  return env.DEMO_GRAFO === '1';
}
