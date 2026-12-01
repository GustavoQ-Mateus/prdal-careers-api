import { HttpModule, HttpService } from '@nestjs/axios';
import { Module } from '@nestjs/common';
import { cabecalhoServico } from '../config/servico';
import { propagarRequestId } from '../observabilidade/propagacao';
import { AiClient } from './ai.client';
import { DocClient } from './doc.client';
import { Resiliencia } from './resiliencia';

@Module({
  imports: [
    HttpModule.registerAsync({
      useFactory: () => ({ timeout: 60000, headers: cabecalhoServico() }),
    }),
  ],
  providers: [AiClient, DocClient],
  exports: [AiClient, DocClient],
})
export class ClientsModule {
  constructor(http: HttpService) {
    propagarRequestId(http);
    new Resiliencia([
      { servico: 'ai-service', base: process.env.AI_SERVICE_URL ?? 'http://localhost:8000' },
      { servico: 'doc-service', base: process.env.DOC_SERVICE_URL ?? 'http://localhost:8080' },
    ]).instalar(http);
  }
}
