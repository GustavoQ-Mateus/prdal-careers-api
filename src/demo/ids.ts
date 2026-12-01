export const NO_WEB = 'web';
export const NO_API = 'api';
export const NO_POSTGRES = 'postgres';

export const IDS_API = {
  auth: 'api:/auth',
  perfil: 'api:/perfil',
  oportunidades: 'api:/oportunidades',
  copiloto: 'api:/copiloto',
  curriculos: 'api:/curriculos',
  pipelineAts: 'api:/pipeline-ats',
  arquivos: 'api:/arquivos',
  jobs: 'api:/jobs',
  demo: 'api:/demo',
} as const;

export const CENTRAIS = [
  'web',
  'api',
  'copiloto',
  'ai-service',
  'llm',
  'doc-service',
  'rabbitmq',
  'worker',
  'batch',
  'lembrete',
  'postgres',
  'armazenamento',
] as const;

export const SERVICOS_ADORMECIDOS = ['batch', 'lembrete'] as const;

export const FILAS = ['prdal.jobs', 'prdal.jobs.dlq', 'prdal.eventos.conversa', 'prdal.eventos.webhook'] as const;

export const EXCHANGE_SINAIS = 'prdal.demo.sinais';

export function idTool(nome: string): string {
  return `copiloto:tool:${nome}`;
}

export function idExchange(nome: string): string {
  return `rabbitmq:exchange:${nome}`;
}
