import { emitirSinal } from './emissor';
import { IDS_API, idExchange, idTool } from './ids';
import type { JobSinal, StatusSinal, TipoSinal } from './sinal';

export type DetalheSinal = { rota?: string; status?: StatusSinal; duracaoMs?: number; correlacaoId?: string };

export function sinalTool(nome: string, detalhe: DetalheSinal = {}): void {
  emitirSinal({ origem: 'copiloto:turno', destino: idTool(nome), tipo: 'interno', ...detalhe });
}

export function sinalChamada(origem: string, destino: string, detalhe: DetalheSinal & { tipo?: TipoSinal } = {}): void {
  const { tipo = 'http', ...resto } = detalhe;
  emitirSinal({ origem, destino, tipo, ...resto });
}

export function sinalLlm(origem: string, tokens: number | undefined, detalhe: DetalheSinal = {}): void {
  emitirSinal({ origem, destino: 'llm', tipo: 'llm', tokens, ...detalhe });
}

export function sinalPublicacao(exchange: string, detalhe: DetalheSinal & { origem?: string; job?: JobSinal } = {}): void {
  const { origem = IDS_API.curriculos, ...resto } = detalhe;
  emitirSinal({ origem, destino: idExchange(exchange), tipo: 'mensagem', ...resto });
}
