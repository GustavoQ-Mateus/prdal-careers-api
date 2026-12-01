import { Controller, Get, Res, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { DifusorSinaisService } from './difusor-sinais.service';

@ApiExcludeController()
@Controller('demo')
@UseGuards(JwtAuthGuard)
export class DemoController {
  constructor(private readonly difusor: DifusorSinaisService) {}

  @Get('sinais')
  sinais(@Res() res: Response): void {
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();
    res.write(': conectado\n\n');
    this.difusor.adicionar(res);
  }
}
