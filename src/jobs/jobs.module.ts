import { Global, Module } from '@nestjs/common';
import { Fila, FilaSqs, modoFila } from './fila';
import { FilaRabbitMq } from './fila-rabbitmq';
import { JobsService } from './jobs.service';

@Global()
@Module({
  providers: [{ provide: Fila, useFactory: () => (modoFila() === 'rabbitmq' ? new FilaRabbitMq() : new FilaSqs()) }, JobsService],
  exports: [Fila, JobsService],
})
export class JobsModule {}
