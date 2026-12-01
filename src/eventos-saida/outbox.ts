import type { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { requestIdAtual } from '../observabilidade/contexto';

export type NomeEventoSaida = 'curriculo.gerado' | 'curriculo.falhou' | 'oportunidade.registrada';

export interface OportunidadeRegistrada {
  oportunidadeId: string;
  usuarioId: string;
  vagaId: string;
  origem: 'manual' | 'importacao' | 'copiloto';
}

export async function gravarEventoSaida(
  tx: Prisma.TransactionClient,
  nome: NomeEventoSaida,
  payload: object,
): Promise<string> {
  const id = randomUUID();
  await tx.eventoSaida.create({
    data: {
      id,
      nome,
      payload: payload as Prisma.InputJsonValue,
      correlacaoId: requestIdAtual() ?? id,
      ocorridoEm: new Date(),
    },
  });
  return id;
}
