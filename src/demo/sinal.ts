export type TipoSinal = 'http' | 'mensagem' | 'llm' | 'interno';
export type StatusSinal = number | 'ok' | 'erro' | 'dlq' | 'circuito_aberto';
export type EstadoJob = 'na_fila' | 'executando' | 'concluido' | 'falhou';
export type JobSinal = { id: string; tipo: string; estado: EstadoJob; etapa?: number; totalEtapas?: number };

export interface Sinal {
  id: string;
  ocorridoEm: string;
  correlacaoId: string;
  origem: string;
  destino: string;
  tipo: TipoSinal;
  rota?: string;
  status?: StatusSinal;
  duracaoMs?: number;
  job?: JobSinal;
  tokens?: number;
}

export type NovoSinal = Omit<Sinal, 'id' | 'ocorridoEm' | 'correlacaoId'> & { correlacaoId?: string };

export type EstadoServico = 'subindo' | 'pronto' | 'degradado' | 'fora' | 'adormecido';
export type EstadoCircuito = 'fechado' | 'meio_aberto' | 'aberto';

export interface EstadoSistema {
  servicos: Record<string, EstadoServico>;
  filas: Record<string, { mensagens: number; consumidores: number }>;
  circuitos: Record<string, EstadoCircuito>;
}
