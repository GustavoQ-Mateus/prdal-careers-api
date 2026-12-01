require('reflect-metadata');
const assert = require('node:assert/strict');
const net = require('node:net');
const test = require('node:test');
const { Controller, Get, Module } = require('@nestjs/common');
const { NestFactory } = require('@nestjs/core');

const { modulosDemo } = require('../dist/demo/demo.module');
const { ConexaoDemo } = require('../dist/demo/conexao');
const { emitirSinal, montarSinal, usarCanalDoEmissor } = require('../dist/demo/emissor');
const { classificarServico, estadoAdormecido, lerFilas } = require('../dist/demo/estado-servicos');
const { noDaRota, rotaSemIds } = require('../dist/demo/rota-base');
const { sinaisHttp } = require('../dist/demo/sinais-http.middleware');
const { registrarCircuito, circuitosAtuais, limparCircuitos } = require('../dist/demo/circuitos');

function canalQueRegistra() {
  const publicados = [];
  return {
    publicados,
    publish: (exchange, _chave, conteudo, opcoes) =>
      publicados.push({ exchange, sinal: JSON.parse(conteudo.toString()), opcoes }),
  };
}

function comFlag(valor, t) {
  const anterior = process.env.DEMO_GRAFO;
  if (valor === undefined) delete process.env.DEMO_GRAFO;
  else process.env.DEMO_GRAFO = valor;
  t.after(() => {
    if (anterior === undefined) delete process.env.DEMO_GRAFO;
    else process.env.DEMO_GRAFO = anterior;
    usarCanalDoEmissor(() => null);
  });
}

async function portaFechada() {
  const servidor = net.createServer();
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  const { port } = servidor.address();
  await new Promise((resolve) => servidor.close(resolve));
  return port;
}

async function appCom(imports, controllers = [], middleware) {
  class ModuloTeste {
    configure(consumer) {
      if (middleware) consumer.apply(middleware).forRoutes('{*splat}');
    }
  }
  Module({ imports, controllers })(ModuloTeste);
  const app = await NestFactory.create(ModuloTeste, { logger: false });
  await app.listen(0, '127.0.0.1');
  return { app, url: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
}

class RotaReal {
  responder() {
    return { ok: true };
  }
}
Controller('oportunidades')(RotaReal);
Get()(RotaReal.prototype, 'responder', Object.getOwnPropertyDescriptor(RotaReal.prototype, 'responder'));

test('CA11: com DEMO_GRAFO desligado o modulo nao entra e /demo/sinais responde 404', async (t) => {
  comFlag(undefined, t);

  const modulos = modulosDemo();
  const { app, url } = await appCom(modulos);
  t.after(() => app.close());
  const resposta = await fetch(`${url}/demo/sinais`);

  assert.deepEqual(modulos, []);
  assert.equal(resposta.status, 404);
});

test('CA11: com DEMO_GRAFO desligado nenhum sinal e publicado', (t) => {
  comFlag(undefined, t);
  const canal = canalQueRegistra();
  usarCanalDoEmissor(() => canal);

  emitirSinal({ origem: 'web', destino: 'api:/auth', tipo: 'http' });

  assert.equal(canal.publicados.length, 0);
});

test('com a flag ligada o sinal vai para prdal.demo.sinais nao persistente e com validade curta', (t) => {
  comFlag('1', t);
  const canal = canalQueRegistra();
  usarCanalDoEmissor(() => canal);

  emitirSinal({ origem: 'web', destino: 'api:/auth', tipo: 'http', status: 200, correlacaoId: 'c1' });

  assert.equal(canal.publicados.length, 1);
  const [{ exchange, sinal, opcoes }] = canal.publicados;
  assert.equal(exchange, 'prdal.demo.sinais');
  assert.equal(opcoes.persistent, false);
  assert.equal(opcoes.expiration, '10000');
  assert.deepEqual(Object.keys(sinal).sort(), ['correlacaoId', 'destino', 'id', 'ocorridoEm', 'origem', 'status', 'tipo']);
});

test('CA12: broker caindo no meio nao derruba a requisicao real', async (t) => {
  comFlag('1', t);
  usarCanalDoEmissor(() => ({
    publish() {
      throw new Error('canal fechado');
    },
  }));
  const { app, url } = await appCom([], [RotaReal], sinaisHttp);
  t.after(() => app.close());

  const resposta = await fetch(`${url}/oportunidades`);

  assert.equal(resposta.status, 200);
  assert.deepEqual(await resposta.json(), { ok: true });
});

test('CA12: sem broker a conexao da demo nao lanca, fica sem canal e a requisicao segue', async (t) => {
  comFlag('1', t);
  const conexao = new ConexaoDemo(`amqp://127.0.0.1:${await portaFechada()}`);
  t.after(() => conexao.encerrar());
  conexao.iniciar();
  usarCanalDoEmissor(() => conexao.canal());
  const { app, url } = await appCom([], [RotaReal], sinaisHttp);
  t.after(() => app.close());

  const inicio = Date.now();
  const resposta = await fetch(`${url}/oportunidades`);

  assert.equal(resposta.status, 200);
  assert.equal(conexao.canal(), null);
  assert.ok(Date.now() - inicio < 1_000);
});

test('middleware emite http de web para a rota base, sem ids nem corpo', async (t) => {
  comFlag('1', t);
  const canal = canalQueRegistra();
  usarCanalDoEmissor(() => canal);
  const { app, url } = await appCom([], [RotaReal], sinaisHttp);
  t.after(() => app.close());

  await fetch(`${url}/oportunidades`);
  await new Promise((resolve) => setTimeout(resolve, 20));

  const [{ sinal }] = canal.publicados;
  assert.equal(sinal.origem, 'web');
  assert.equal(sinal.destino, 'api:/oportunidades');
  assert.equal(sinal.rota, 'GET /oportunidades');
  assert.equal(sinal.status, 200);
  assert.equal(typeof sinal.duracaoMs, 'number');
});

test('rota base segue os ids da topologia', () => {
  assert.equal(noDaRota('/auth/login'), 'api:/auth');
  assert.equal(noDaRota('/perfil-mestre'), 'api:/perfil');
  assert.equal(noDaRota('/copiloto/mensagens'), 'api:/copiloto');
  assert.equal(noDaRota('/curriculos/abc123def/pdf'), 'api:/arquivos');
  assert.equal(noDaRota('/oportunidades/abc/analisar-ats'), 'api:/pipeline-ats');
  assert.equal(noDaRota('/oportunidades/abc/gerar-cv'), 'api:/curriculos');
  assert.equal(noDaRota('/geracoes-curriculo/j1'), 'api:/jobs');
  assert.equal(noDaRota('/taxonomia'), 'api');
  assert.equal(rotaSemIds('/oportunidades/3f2a9c1e-77aa-4b1b-9d0e-0a1b2c3d4e5f/curriculos'), '/oportunidades/:id/curriculos');
});

test('estado do servico: subindo ate o primeiro ready, degradado depois, fora sem resposta', () => {
  assert.equal(classificarServico({ vivo: false, pronto: false }, 'pronto'), 'fora');
  assert.equal(classificarServico({ vivo: true, pronto: false }, undefined), 'subindo');
  assert.equal(classificarServico({ vivo: true, pronto: false }, 'fora'), 'subindo');
  assert.equal(classificarServico({ vivo: true, pronto: true }, 'subindo'), 'pronto');
  assert.equal(classificarServico({ vivo: true, pronto: false }, 'pronto'), 'degradado');
  assert.equal(estadoAdormecido(undefined, 10_000, 8_000), 'adormecido');
  assert.equal(estadoAdormecido(5_000, 10_000, 8_000), 'subindo');
  assert.equal(estadoAdormecido(1_000, 10_000, 8_000), 'adormecido');
});

test('filas da api de gestao viram mensagens e consumidores so das filas conhecidas', () => {
  const filas = lerFilas(
    [
      { name: 'prdal.jobs', messages: 3, consumers: 1 },
      { name: 'outra', messages: 9, consumers: 0 },
      { name: 'prdal.jobs.dlq', messages: 2 },
    ],
    ['prdal.jobs', 'prdal.jobs.dlq'],
  );

  assert.deepEqual(filas, {
    'prdal.jobs': { mensagens: 3, consumidores: 1 },
    'prdal.jobs.dlq': { mensagens: 2, consumidores: 0 },
  });
  assert.deepEqual(lerFilas({ erro: 'x' }, ['prdal.jobs']), {});
});

test('registro de circuito aparece no estado', (t) => {
  t.after(limparCircuitos);

  registrarCircuito('api', 'ai-service', 'aberto');

  assert.deepEqual(circuitosAtuais(), { 'api->ai-service': 'aberto' });
});

test('sonda manda o token de servico e o doc-service protegido aparece pronto', async (t) => {
  const http = require('node:http');
  const { sondarHttp } = require('../dist/demo/sonda-estado.service');
  const { cabecalhoServico } = require('../dist/config/servico');
  const token = 'token-de-servico-de-teste-com-mais-de-32-bytes';
  const anterior = process.env.SERVICE_TOKEN;
  process.env.SERVICE_TOKEN = token;
  t.after(() => {
    if (anterior === undefined) delete process.env.SERVICE_TOKEN;
    else process.env.SERVICE_TOKEN = anterior;
  });
  const servidor = http.createServer((req, res) => {
    const autorizado = req.headers['x-prdal-servico'] === token;
    res.statusCode = req.url === '/health' || autorizado ? 200 : 401;
    res.end('{}');
  });
  await new Promise((resolve) => servidor.listen(0, '127.0.0.1', resolve));
  t.after(() => servidor.close());
  const base = `http://127.0.0.1:${servidor.address().port}`;

  const semToken = await sondarHttp(base);
  const comToken = await sondarHttp(base, cabecalhoServico());

  assert.deepEqual(semToken, { vivo: true, pronto: false });
  assert.deepEqual(comToken, { vivo: true, pronto: true });
});

test('sinal montado usa a correlacao informada', () => {
  const sinal = montarSinal({ origem: 'a', destino: 'b', tipo: 'interno', correlacaoId: 'x' }, new Date('2026-12-01T20:00:00Z'));

  assert.equal(sinal.correlacaoId, 'x');
  assert.equal(sinal.ocorridoEm, '2026-12-01T20:00:00.000Z');
});
