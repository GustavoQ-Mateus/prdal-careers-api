import type { EstadoServico } from './sinal';

export type Sonda = { vivo: boolean; pronto: boolean };

export function classificarServico(sonda: Sonda, anterior: EstadoServico | undefined): EstadoServico {
  if (!sonda.vivo) return 'fora';
  if (sonda.pronto) return 'pronto';
  if (anterior === undefined || anterior === 'fora' || anterior === 'subindo') return 'subindo';
  return 'degradado';
}

export function estadoAdormecido(ultimoSinalEm: number | undefined, agora: number, janelaMs: number): EstadoServico {
  return ultimoSinalEm !== undefined && agora - ultimoSinalEm < janelaMs ? 'subindo' : 'adormecido';
}

export type FilaGestao = { name?: unknown; messages?: unknown; consumers?: unknown };

export function lerFilas(resposta: unknown, nomes: readonly string[]): Record<string, { mensagens: number; consumidores: number }> {
  const lista = Array.isArray(resposta) ? (resposta as FilaGestao[]) : [];
  const filas: Record<string, { mensagens: number; consumidores: number }> = {};
  for (const fila of lista) {
    if (typeof fila.name !== 'string' || !nomes.includes(fila.name)) continue;
    filas[fila.name] = {
      mensagens: typeof fila.messages === 'number' ? fila.messages : 0,
      consumidores: typeof fila.consumers === 'number' ? fila.consumers : 0,
    };
  }
  return filas;
}
