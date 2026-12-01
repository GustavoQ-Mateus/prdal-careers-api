const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const axios = require('axios');
const { HttpService } = require('@nestjs/axios');
const { Resiliencia, Circuito, ServicoIndisponivel, esperaDaRetentativa } = require('../dist/clients/resiliencia');
const { FiltroErros } = require('../dist/observabilidade/erros');
const { circuitosAtuais } = require('../dist/demo/circuitos');

function servicoControlado(t) {
  const estado = { no_ar: true, chamadas: [] };
  return new Promise((resolver) => {
    const srv = http.createServer((req, res) => {
      estado.chamadas.push(`${req.method} ${req.url}`);
      req.resume();
      if (!estado.no_ar) {
        res.statusCode = 503;
        return res.end('{"detail":"subindo"}');
      }
      res.end('{"ok":true}');
    });
    srv.listen(0, '127.0.0.1', () => {
      t.after(() => srv.close());
      resolver({ estado, base: `http://127.0.0.1:${srv.address().port}` });
    });
  });
}

function clienteResiliente(base, opcoes = { limiteFalhas: 2, abertoMs: 300 }) {
  const servico = new HttpService(axios.create({ timeout: 2000 }));
  const resiliencia = new Resiliencia([{ servico: 'ai-service', base }], opcoes, 2, async () => {});
  resiliencia.instalar(servico);
  return { http: servico.axiosRef, resiliencia };
}

test('CA11: falhas seguidas abrem o circuito, a chamada seguinte vira 503 sem tocar no servico e ele fecha sozinho quando volta', async (t) => {
  const { estado, base } = await servicoControlado(t);
  const { http: cliente, resiliencia } = clienteResiliente(base);
  estado.no_ar = false;

  await assert.rejects(() => cliente.post(`${base}/analisar-ats`, {}), ServicoIndisponivel);
  await assert.rejects(() => cliente.post(`${base}/analisar-ats`, {}), ServicoIndisponivel);
  assert.equal(resiliencia.circuito('ai-service').estado, 'aberto');
  assert.equal(circuitosAtuais()['api->ai-service'], 'aberto');
  const chamadasAntes = estado.chamadas.length;
  const recusa = await cliente.post(`${base}/analisar-ats`, {}).catch((erro) => erro);
  assert.ok(recusa instanceof ServicoIndisponivel);
  assert.equal(recusa.getStatus(), 503);
  assert.ok(recusa.getResponse().retryAfter >= 1);
  assert.equal(recusa.getResponse().codigo, 'ai_service_indisponivel');
  assert.equal(estado.chamadas.length, chamadasAntes);

  estado.no_ar = true;
  await new Promise((r) => setTimeout(r, 350));
  const resposta = await cliente.post(`${base}/analisar-ats`, {});

  assert.equal(resposta.status, 200);
  assert.equal(resiliencia.circuito('ai-service').estado, 'fechado');
  assert.equal(circuitosAtuais()['api->ai-service'], 'fechado');
});

test('so chamada idempotente e repetida: GET tenta de novo e POST nao', async (t) => {
  const { estado, base } = await servicoControlado(t);
  const { http: cliente } = clienteResiliente(base, { limiteFalhas: 10, abertoMs: 300 });
  estado.no_ar = false;

  await assert.rejects(() => cliente.get(`${base}/classify/taxonomy`), ServicoIndisponivel);
  await assert.rejects(() => cliente.post(`${base}/score`, {}), ServicoIndisponivel);

  assert.equal(estado.chamadas.filter((c) => c === 'GET /classify/taxonomy').length, 3);
  assert.equal(estado.chamadas.filter((c) => c === 'POST /score').length, 1);
});

test('erro de negocio do servico nao conta como falha nem vira 503', async (t) => {
  const srv = http.createServer((_req, res) => {
    res.statusCode = 422;
    res.end('{"detail":"vaga sem descricao"}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const { http: cliente, resiliencia } = clienteResiliente(base, { limiteFalhas: 1, abertoMs: 300 });

  const erro = await cliente.post(`${base}/analisar-ats`, {}).catch((e) => e);

  assert.equal(erro.response.status, 422);
  assert.equal(resiliencia.circuito('ai-service').estado, 'fechado');
});

test('url de outro destino passa direto, sem circuito', async (t) => {
  const { base } = await servicoControlado(t);
  const { http: cliente } = clienteResiliente('http://servico-que-nao-existe:1');

  const resposta = await cliente.get(`${base}/qualquer`);

  assert.equal(resposta.status, 200);
});

test('meio aberto deixa passar uma sondagem e volta a abrir se ela falhar', () => {
  let agora = 0;
  const circuito = new Circuito('doc-service', { limiteFalhas: 1, abertoMs: 1000 }, () => agora);
  circuito.falha();
  assert.equal(circuito.permitir(), false);

  agora = 1000;
  assert.equal(circuito.permitir(), true);
  assert.equal(circuito.estado, 'meio_aberto');
  assert.equal(circuito.permitir(), false);
  circuito.falha();

  assert.equal(circuito.estado, 'aberto');
  assert.equal(circuito.retryAfterS, 1);
});

test('espera da retentativa cresce com teto e jitter', () => {
  assert.equal(esperaDaRetentativa(0, () => 0), 100);
  assert.equal(esperaDaRetentativa(0, () => 1), 200);
  assert.equal(esperaDaRetentativa(10, () => 1), 2000);
});

test('503 do servico chega ao cliente com Retry-After e codigo estavel', () => {
  const cabecalhos = {};
  let status;
  let corpo;
  const res = {
    headersSent: false,
    setHeader: (nome, valor) => { cabecalhos[nome] = valor; },
    getHeader: () => undefined,
    status(codigo) { status = codigo; return this; },
    json(dados) { corpo = dados; },
  };
  const host = { switchToHttp: () => ({ getResponse: () => res }) };

  new FiltroErros().catch(new ServicoIndisponivel('doc-service', 12), host);

  assert.equal(status, 503);
  assert.equal(cabecalhos['Retry-After'], '12');
  assert.equal(corpo.erro.codigo, 'doc_service_indisponivel');
  assert.match(corpo.erro.mensagem, /doc-service está indisponível/);
});
