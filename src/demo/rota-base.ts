import { IDS_API, NO_API } from './ids';

const POR_SEGMENTO: Record<string, string> = {
  auth: IDS_API.auth,
  'perfil-mestre': IDS_API.perfil,
  perfil: IDS_API.perfil,
  oportunidades: IDS_API.oportunidades,
  candidaturas: IDS_API.oportunidades,
  pipeline: IDS_API.oportunidades,
  lotes: IDS_API.oportunidades,
  copiloto: IDS_API.copiloto,
  curriculos: IDS_API.curriculos,
  'geracoes-curriculo': IDS_API.jobs,
  'pipeline-ats': IDS_API.pipelineAts,
  demo: IDS_API.demo,
};

const REGRAS_ESPECIFICAS: [RegExp, string][] = [
  [/^\/curriculos\/[^/]+\/(pdf|docx|pacote|arquivos)$/, IDS_API.arquivos],
  [/^\/oportunidades\/[^/]+\/analisar-ats$/, IDS_API.pipelineAts],
  [/^\/oportunidades\/[^/]+\/(curriculos|gerar-cv)$/, IDS_API.curriculos],
  [/^\/conta\/exportacoes(\/|$)/, IDS_API.jobs],
];

export function noDaRota(caminhoSemPrefixo: string): string {
  const caminho = caminhoSemPrefixo.split('?')[0].replace(/\/+$/, '') || '/';
  for (const [padrao, no] of REGRAS_ESPECIFICAS) if (padrao.test(caminho)) return no;
  const segmento = caminho.split('/')[1] ?? '';
  return POR_SEGMENTO[segmento] ?? NO_API;
}

const SEGMENTO_ID = /^(?=.*\d)[A-Za-z0-9_-]{8,}$/;

export function rotaSemIds(caminho: string): string {
  return caminho
    .split('/')
    .map((segmento) => (SEGMENTO_ID.test(segmento) ? ':id' : segmento))
    .join('/');
}
