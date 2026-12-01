import { Injectable } from '@nestjs/common';
import { cabecalhoServico } from '../config/servico';
import { PrismaService } from '../prisma/prisma.service';
import { circuitosAtuais } from './circuitos';
import { ConexaoDemo } from './conexao';
import { ouvirSinaisEmitidos } from './emissor';
import { classificarServico, estadoAdormecido, lerFilas, type Sonda } from './estado-servicos';
import { FILAS, SERVICOS_ADORMECIDOS } from './ids';
import type { EstadoServico, EstadoSistema } from './sinal';

const PRAZO_SONDA_MS = 1_200;
const JANELA_ACORDADO_MS = 8_000;

async function responde(url: string, cabecalhos: Record<string, string> = {}): Promise<{ ok: boolean; corpo?: unknown }> {
  try {
    const resposta = await fetch(url, { headers: cabecalhos, signal: AbortSignal.timeout(PRAZO_SONDA_MS) });
    const corpo = resposta.headers.get('content-type')?.includes('json') ? await resposta.json() : undefined;
    return { ok: resposta.ok, corpo };
  } catch {
    return { ok: false };
  }
}

export async function sondarHttp(base: string, cabecalhos: Record<string, string> = {}): Promise<Sonda> {
  const [vivo, pronto] = await Promise.all([responde(`${base}/health`, cabecalhos), responde(`${base}/ready`, cabecalhos)]);
  return { vivo: vivo.ok || pronto.ok, pronto: pronto.ok };
}

@Injectable()
export class SondaEstadoService {
  private readonly anteriores: Record<string, EstadoServico> = {};
  private readonly acordadosEm: Record<string, number> = {};

  constructor(
    private readonly prisma: PrismaService,
    private readonly conexao: ConexaoDemo,
  ) {
    ouvirSinaisEmitidos((sinal) => {
      const central = sinal.origem.split(':')[0];
      if ((SERVICOS_ADORMECIDOS as readonly string[]).includes(central)) this.acordadosEm[central] = Date.now();
    });
  }

  async coletar(): Promise<EstadoSistema> {
    const env = process.env;
    const sondas: Record<string, Promise<Sonda>> = {
      api: sondarHttp(`http://127.0.0.1:${env.PORT ?? 3000}`),
      'ai-service': sondarHttp(env.AI_SERVICE_URL ?? 'http://localhost:8000', cabecalhoServico()),
      'doc-service': sondarHttp(env.DOC_SERVICE_URL ?? 'http://localhost:8080', cabecalhoServico()),
      postgres: this.sondarPostgres(),
      rabbitmq: this.sondarRabbit(),
    };
    if (env.WORKER_URL) sondas.worker = sondarHttp(env.WORKER_URL, cabecalhoServico());
    const [resultados, filas] = await Promise.all([
      Promise.all(Object.entries(sondas).map(async ([id, sonda]) => [id, await sonda] as const)),
      this.filas(),
    ]);
    const servicos: Record<string, EstadoServico> = { web: 'pronto' };
    for (const [id, sonda] of resultados) {
      servicos[id] = classificarServico(sonda, this.anteriores[id]);
      this.anteriores[id] = servicos[id];
    }
    servicos.copiloto = servicos.api;
    const agora = Date.now();
    for (const id of SERVICOS_ADORMECIDOS) servicos[id] = estadoAdormecido(this.acordadosEm[id], agora, JANELA_ACORDADO_MS);
    return { servicos, filas, circuitos: circuitosAtuais() };
  }

  private async sondarPostgres(): Promise<Sonda> {
    try {
      await Promise.race([
        this.prisma.$queryRaw`SELECT 1`,
        new Promise((_, rejeitar) => setTimeout(() => rejeitar(new Error('prazo')), PRAZO_SONDA_MS).unref()),
      ]);
      return { vivo: true, pronto: true };
    } catch {
      return { vivo: false, pronto: false };
    }
  }

  private async sondarRabbit(): Promise<Sonda> {
    const gestao = this.gestao();
    if (!gestao) {
      const conectado = this.conexao.canal() !== null;
      return { vivo: conectado, pronto: conectado };
    }
    const { ok } = await responde(`${gestao.url}/api/overview`, gestao.cabecalhos);
    return { vivo: ok, pronto: ok && this.conexao.canal() !== null };
  }

  private async filas(): Promise<EstadoSistema['filas']> {
    const gestao = this.gestao();
    if (!gestao) return {};
    const { ok, corpo } = await responde(`${gestao.url}/api/queues`, gestao.cabecalhos);
    return ok ? lerFilas(corpo, FILAS) : {};
  }

  private gestao(): { url: string; cabecalhos: Record<string, string> } | null {
    const url = process.env.RABBITMQ_GESTAO_URL?.replace(/\/+$/, '');
    if (!url) return null;
    const usuario = process.env.RABBITMQ_USUARIO ?? '';
    const senha = process.env.RABBITMQ_SENHA ?? '';
    return { url, cabecalhos: { authorization: `Basic ${Buffer.from(`${usuario}:${senha}`).toString('base64')}` } };
  }
}
