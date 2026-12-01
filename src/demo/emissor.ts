import { randomUUID } from 'node:crypto';
import { requestIdAtual } from '../observabilidade/contexto';
import { demoGrafoLigado } from './flag';
import { EXCHANGE_SINAIS } from './ids';
import type { NovoSinal, Sinal } from './sinal';

export const VALIDADE_SINAL_MS = 10_000;

export interface CanalPublicacao {
  publish(exchange: string, routingKey: string, conteudo: Buffer, opcoes?: Record<string, unknown>): boolean;
}

let obterCanal: () => CanalPublicacao | null = () => null;
const ouvintesLocais = new Set<(sinal: Sinal) => void>();

export function usarCanalDoEmissor(fonte: () => CanalPublicacao | null): void {
  obterCanal = fonte;
}

export function ouvirSinaisEmitidos(ouvinte: (sinal: Sinal) => void): () => void {
  ouvintesLocais.add(ouvinte);
  return () => ouvintesLocais.delete(ouvinte);
}

export function montarSinal(novo: NovoSinal, agora = new Date()): Sinal {
  return {
    ...novo,
    id: randomUUID(),
    ocorridoEm: agora.toISOString(),
    correlacaoId: novo.correlacaoId ?? requestIdAtual() ?? randomUUID(),
  };
}

export function emitirSinal(novo: NovoSinal): void {
  if (!demoGrafoLigado()) return;
  try {
    const canal = obterCanal();
    if (!canal) return;
    canal.publish(EXCHANGE_SINAIS, '', Buffer.from(JSON.stringify(montarSinal(novo))), {
      persistent: false,
      expiration: String(VALIDADE_SINAL_MS),
      contentType: 'application/json',
    });
  } catch {
    // Descarte proposital: a demonstracao nunca pode afetar a requisicao real.
  }
}

export function notificarSinalRecebido(sinal: Sinal): void {
  for (const ouvinte of ouvintesLocais) ouvinte(sinal);
}
