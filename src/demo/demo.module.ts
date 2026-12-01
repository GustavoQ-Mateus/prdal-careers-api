import { type DynamicModule, Module, type MiddlewareConsumer, type NestModule, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { ConexaoDemo } from './conexao';
import { DemoController } from './demo.controller';
import { DifusorSinaisService } from './difusor-sinais.service';
import { usarCanalDoEmissor } from './emissor';
import { demoGrafoLigado } from './flag';
import { sinaisHttp } from './sinais-http.middleware';
import { SondaEstadoService } from './sonda-estado.service';

const URL_RABBITMQ_PADRAO = 'amqp://localhost:5672';

@Module({
  controllers: [DemoController],
  providers: [
    { provide: ConexaoDemo, useFactory: () => new ConexaoDemo(process.env.RABBITMQ_URL ?? URL_RABBITMQ_PADRAO) },
    SondaEstadoService,
    DifusorSinaisService,
  ],
})
export class DemoModule implements NestModule, OnModuleInit, OnModuleDestroy {
  constructor(private readonly conexao: ConexaoDemo) {}

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(sinaisHttp).forRoutes('{*splat}');
  }

  onModuleInit(): void {
    usarCanalDoEmissor(() => this.conexao.canal());
    this.conexao.iniciar();
  }

  async onModuleDestroy(): Promise<void> {
    usarCanalDoEmissor(() => null);
    await this.conexao.encerrar();
  }
}

export function modulosDemo(env: Record<string, string | undefined> = process.env): DynamicModule[] {
  return demoGrafoLigado(env) ? [{ module: DemoModule }] : [];
}
