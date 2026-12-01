import type { HttpService } from '@nestjs/axios';
import { Logger, ServiceUnavailableException } from '@nestjs/common';
import { AxiosError, type AxiosResponse, type InternalAxiosRequestConfig } from 'axios';
import { registrarCircuito } from '../demo/circuitos';
import { sinalChamada } from '../demo/ganchos';
import { requestIdAtual } from '../observabilidade/contexto';

export type EstadoCircuito = 'fechado' | 'meio_aberto' | 'aberto';

const ORIGEM = 'api';
const METODOS_IDEMPOTENTES = new Set(['get', 'head', 'options']);
const STATUS_INDISPONIVEL = new Set([502, 503, 504]);
const ESPERA_BASE_MS = 200;
const ESPERA_TETO_MS = 2000;

type Env = Record<string, string | undefined>;

function inteiroPositivo(valor: string | undefined, padrao: number): number {
  const numero = Number(valor);
  return Number.isInteger(numero) && numero > 0 ? numero : padrao;
}

export interface OpcoesCircuito {
  limiteFalhas: number;
  abertoMs: number;
}

export function opcoesCircuito(env: Env = process.env): OpcoesCircuito {
  return {
    limiteFalhas: inteiroPositivo(env.CIRCUITO_LIMITE_FALHAS, 5),
    abertoMs: inteiroPositivo(env.CIRCUITO_ABERTO_MS, 30_000),
  };
}

export function esperaDaRetentativa(tentativa: number, sorteio: () => number = Math.random): number {
  const teto = Math.min(ESPERA_BASE_MS * 2 ** tentativa, ESPERA_TETO_MS);
  return Math.floor(teto / 2 + sorteio() * (teto / 2));
}

export class Circuito {
  private estadoAtual: EstadoCircuito = 'fechado';
  private falhas = 0;
  private abertoAte = 0;
  private sondando = false;

  constructor(
    readonly servico: string,
    private readonly opcoes: OpcoesCircuito,
    private readonly agora: () => number = Date.now,
  ) {}

  get estado(): EstadoCircuito {
    return this.estadoAtual;
  }

  get retryAfterS(): number {
    return Math.max(1, Math.ceil((this.abertoAte - this.agora()) / 1000));
  }

  permitir(): boolean {
    if (this.estadoAtual === 'fechado') return true;
    if (this.estadoAtual === 'aberto' && this.agora() < this.abertoAte) return false;
    if (this.sondando) return false;
    this.mudar('meio_aberto');
    this.sondando = true;
    return true;
  }

  sucesso(): void {
    this.falhas = 0;
    this.sondando = false;
    if (this.estadoAtual !== 'fechado') this.mudar('fechado');
  }

  falha(): void {
    this.sondando = false;
    this.falhas += 1;
    if (this.estadoAtual === 'meio_aberto' || this.falhas >= this.opcoes.limiteFalhas) {
      this.abertoAte = this.agora() + this.opcoes.abertoMs;
      this.mudar('aberto');
    }
  }

  private mudar(estado: EstadoCircuito): void {
    this.estadoAtual = estado;
    registrarCircuito(ORIGEM, this.servico, estado);
  }
}

export class ServicoIndisponivel extends ServiceUnavailableException {
  constructor(readonly servico: string, readonly retryAfterSegundos: number, causa?: string) {
    super({
      message: `O serviço ${servico} está indisponível agora. Tente de novo em ${retryAfterSegundos} segundos.`,
      codigo: `${servico.replace('-', '_')}_indisponivel`,
      retryAfter: retryAfterSegundos,
      ...(causa ? { causa } : {}),
    });
  }
}

export function indisponibilidade(erro: unknown): boolean {
  if (!(erro instanceof AxiosError)) return false;
  if (erro.code === 'ERR_CANCELED') return false;
  if (!erro.response) return true;
  return STATUS_INDISPONIVEL.has(erro.response.status);
}

interface Destino {
  servico: string;
  base: string;
}

interface Marcas {
  servico?: string;
  inicio?: number;
  tentativa?: number;
}

type ConfigMarcada = InternalAxiosRequestConfig & { _resiliencia?: Marcas };

export class Resiliencia {
  private readonly logger = new Logger('Resiliencia');
  private readonly circuitos = new Map<string, Circuito>();

  constructor(
    private readonly destinos: Destino[],
    private readonly opcoes: OpcoesCircuito = opcoesCircuito(),
    private readonly maxRetentativas = 2,
    private readonly dormir: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {
    for (const { servico } of destinos) this.circuitos.set(servico, new Circuito(servico, opcoes));
  }

  circuito(servico: string): Circuito | undefined {
    return this.circuitos.get(servico);
  }

  instalar(http: HttpService): void {
    const axios = http.axiosRef;
    axios.interceptors.request.use((config) => this.antes(config as ConfigMarcada));
    axios.interceptors.response.use(
      (resposta) => this.depoisDoSucesso(resposta),
      (erro: unknown) => this.depoisDoErro(erro, (config) => axios.request(config)),
    );
  }

  private servicoDe(url: string | undefined): string | undefined {
    if (!url) return undefined;
    return this.destinos.find((destino) => url.startsWith(destino.base))?.servico;
  }

  private antes(config: ConfigMarcada): ConfigMarcada {
    const servico = this.servicoDe(config.url);
    if (!servico) return config;
    const circuito = this.circuitos.get(servico)!;
    if (!circuito.permitir()) {
      sinalChamada(ORIGEM, servico, { status: 'circuito_aberto', correlacaoId: requestIdAtual() });
      throw new ServicoIndisponivel(servico, circuito.retryAfterS, 'circuito aberto');
    }
    config._resiliencia = { ...config._resiliencia, servico, inicio: Date.now() };
    return config;
  }

  private depoisDoSucesso(resposta: AxiosResponse): AxiosResponse {
    const marcas = (resposta.config as ConfigMarcada)._resiliencia;
    if (!marcas?.servico) return resposta;
    this.circuitos.get(marcas.servico)!.sucesso();
    this.sinalizar(marcas, resposta.config, resposta.status);
    return resposta;
  }

  private async depoisDoErro(erro: unknown, repetir: (config: ConfigMarcada) => Promise<unknown>): Promise<unknown> {
    if (!(erro instanceof AxiosError) || !erro.config) throw erro;
    const config = erro.config as ConfigMarcada;
    const marcas = config._resiliencia;
    if (!marcas?.servico) throw erro;
    const circuito = this.circuitos.get(marcas.servico)!;
    this.sinalizar(marcas, config, erro.response?.status ?? 'erro');
    if (!indisponibilidade(erro)) {
      circuito.sucesso();
      throw erro;
    }
    circuito.falha();
    const tentativa = marcas.tentativa ?? 0;
    if (METODOS_IDEMPOTENTES.has((config.method ?? 'get').toLowerCase()) && tentativa < this.maxRetentativas && circuito.estado === 'fechado') {
      await this.dormir(esperaDaRetentativa(tentativa));
      config._resiliencia = { servico: marcas.servico, tentativa: tentativa + 1 };
      return repetir(config);
    }
    this.logger.warn({ mensagem: 'servico indisponivel', servico: marcas.servico, circuito: circuito.estado, erro: erro.message });
    throw new ServicoIndisponivel(marcas.servico, circuito.estado === 'aberto' ? circuito.retryAfterS : 5, erro.message);
  }

  private sinalizar(marcas: Marcas, config: InternalAxiosRequestConfig, status: number | 'erro'): void {
    const rota = `${(config.method ?? 'get').toUpperCase()} ${new URL(config.url ?? '', 'http://x').pathname}`;
    sinalChamada(ORIGEM, marcas.servico!, {
      rota,
      status,
      duracaoMs: marcas.inicio ? Date.now() - marcas.inicio : undefined,
      correlacaoId: requestIdAtual(),
    });
  }
}
