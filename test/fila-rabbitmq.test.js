const assert = require('node:assert/strict');
const test = require('node:test');
const { modoFila } = require('../dist/jobs/fila');
const { FilaRabbitMq, esperaDaReconexao } = require('../dist/jobs/fila-rabbitmq');
const { comRequestId } = require('../dist/observabilidade/contexto');

const RABBIT = process.env.PRDAL_TESTE_RABBITMQ_URL;
const SEM_RABBIT = !RABBIT && 'defina PRDAL_TESTE_RABBITMQ_URL com um rabbitmq descartavel';

async function canalDeTeste(t, { criarFila = true } = {}) {
  const { connect } = require('amqplib');
  const conexao = await connect(RABBIT);
  const canal = await conexao.createChannel();
  t.after(() => conexao.close());
  await canal.deleteQueue('prdal.jobs').catch(() => undefined);
  await canal.assertExchange('prdal.jobs', 'direct', { durable: true });
  if (criarFila) {
    await canal.assertQueue('prdal.jobs', { durable: true, arguments: { 'x-queue-type': 'quorum' } });
    await canal.bindQueue('prdal.jobs', 'prdal.jobs', 'prdal.jobs');
  }
  return canal;
}

test('FILA_MODO ausente fica em sqs, valor desconhecido impede a subida e rabbitmq exige a url', () => {
  assert.equal(modoFila({}), 'sqs');
  assert.equal(modoFila({ FILA_MODO: 'rabbitmq' }), 'rabbitmq');
  assert.throws(() => modoFila({ FILA_MODO: 'kafka' }), /FILA_MODO invalido/);
  assert.throws(() => new FilaRabbitMq({}), /RABBITMQ_URL ausente/);
});

test('a fila rabbitmq e obrigatoria na prontidao e a reconexao cresce com teto e jitter', () => {
  assert.equal(new FilaRabbitMq({ RABBITMQ_URL: 'amqp://127.0.0.1:1' }).obrigatoria, true);
  assert.equal(esperaDaReconexao(0, () => 0), 250);
  assert.equal(esperaDaReconexao(20, () => 1), 30_000);
});

test('broker fora faz o envio falhar para quem chamou, sem derrubar o processo', async () => {
  const fila = new FilaRabbitMq({ RABBITMQ_URL: 'amqp://127.0.0.1:1' });

  await assert.rejects(() => fila.enviar({ jobId: 'job-1', tipo: 'gerar_curriculo' }));
  await assert.rejects(() => fila.verificar());

  await fila.encerrar();
});

test('publicacao confirmada chega a prdal.jobs persistente, com messageId e cabecalhos', { skip: SEM_RABBIT }, async (t) => {
  const canal = await canalDeTeste(t);
  const fila = new FilaRabbitMq({ RABBITMQ_URL: RABBIT });
  t.after(() => fila.encerrar());

  await comRequestId('req-teste', () => fila.enviar({ jobId: 'job-1', tipo: 'gerar_curriculo' }));
  await fila.verificar();

  const mensagem = await canal.get('prdal.jobs', { noAck: true });
  assert.deepEqual(JSON.parse(mensagem.content.toString()), { jobId: 'job-1', tipo: 'gerar_curriculo' });
  assert.equal(mensagem.properties.deliveryMode, 2);
  assert.match(mensagem.properties.messageId, /^[0-9a-f-]{36}$/);
  assert.equal(mensagem.properties.headers.correlacaoId, 'req-teste');
  assert.ok(!Number.isNaN(Date.parse(mensagem.properties.headers.ocorridoEm)));
});

test('sem a fila prdal.jobs a api fica sem prontidao e continua publicando quando ela aparece', { skip: SEM_RABBIT }, async (t) => {
  const canal = await canalDeTeste(t, { criarFila: false });
  const fila = new FilaRabbitMq({ RABBITMQ_URL: RABBIT });
  t.after(() => fila.encerrar());

  await assert.rejects(() => fila.verificar(), /NOT_FOUND|404/);
  await canal.assertQueue('prdal.jobs', { durable: true, arguments: { 'x-queue-type': 'quorum' } });
  await canal.bindQueue('prdal.jobs', 'prdal.jobs', 'prdal.jobs');

  await fila.verificar();
  await fila.enviar({ jobId: 'job-2', tipo: 'gerar_curriculo' });
  assert.equal((await canal.checkQueue('prdal.jobs')).messageCount, 1);
});
