import type { NextFunction, Request, Response } from 'express';
import { semPrefixo } from '../config/prefixo';
import { HEADER_REQUEST_ID } from '../observabilidade/contexto';
import { emitirSinal } from './emissor';
import { IDS_API, NO_POSTGRES, NO_WEB } from './ids';
import { noDaRota, rotaSemIds } from './rota-base';

const ROTAS_IGNORADAS = new Set(['/health', '/ready', '/demo/sinais']);
const ROTAS_COM_BANCO = /^\/auth\/(login|register)$/;
const PRIMEIRO_STATUS_DE_ERRO = 500;

export function sinaisHttp(req: Request, res: Response, next: NextFunction): void {
  const bruto = req.originalUrl.split('?')[0];
  const caminho = semPrefixo(bruto) ?? bruto;
  if (req.method === 'OPTIONS' || ROTAS_IGNORADAS.has(caminho)) {
    next();
    return;
  }
  const inicio = Date.now();
  res.once('close', () => {
    const correlacaoId = String(res.getHeader(HEADER_REQUEST_ID) ?? '') || undefined;
    const destino = noDaRota(caminho);
    emitirSinal({
      origem: NO_WEB,
      destino,
      tipo: 'http',
      rota: `${req.method} ${rotaSemIds(caminho)}`,
      status: res.statusCode,
      duracaoMs: Date.now() - inicio,
      correlacaoId,
    });
    if (destino === IDS_API.auth && ROTAS_COM_BANCO.test(caminho) && res.statusCode < PRIMEIRO_STATUS_DE_ERRO) {
      emitirSinal({ origem: IDS_API.auth, destino: NO_POSTGRES, tipo: 'interno', status: 'ok', correlacaoId });
    }
  });
  next();
}
