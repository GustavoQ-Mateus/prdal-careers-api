const assert = require('node:assert/strict');
const test = require('node:test');
const { Prisma } = require('@prisma/client');
const { ConversasRepositorio, OportunidadeNaoEncontrada } = require('../dist/repositorios/conversas.repositorio');

function violacaoDeFk() {
  return new Prisma.PrismaClientKnownRequestError('Foreign key constraint violated: copiloto_conversas_oportunidade_id_fkey', {
    code: 'P2003',
    clientVersion: Prisma.prismaVersion.client,
  });
}

test('A3: criar conversa com oportunidade inexistente responde 404 com codigo estavel, nao 500', async () => {
  const repositorio = new ConversasRepositorio({ copilotoConversa: { create: async () => { throw violacaoDeFk(); } } });

  const erro = await repositorio.criar('usuario-1', 'assistido', 'vaga-que-nao-existe').catch((e) => e);

  assert.ok(erro instanceof OportunidadeNaoEncontrada);
  assert.equal(erro.getStatus(), 404);
  assert.equal(erro.getResponse().codigo, 'oportunidade_nao_encontrada');
});

test('A3: trocar a oportunidade da conversa por uma inexistente responde 404 com codigo estavel', async () => {
  const repositorio = new ConversasRepositorio({ copilotoConversa: { update: async () => { throw violacaoDeFk(); } } });

  const erro = await repositorio.atualizarModo('conversa-1', 'assistido', 'vaga-que-nao-existe').catch((e) => e);

  assert.equal(erro.getStatus(), 404);
  assert.equal(erro.getResponse().codigo, 'oportunidade_nao_encontrada');
});

test('outro erro do banco segue como antes', async () => {
  const repositorio = new ConversasRepositorio({ copilotoConversa: { create: async () => { throw new Error('conexao perdida'); } } });

  await assert.rejects(() => repositorio.criar('usuario-1', 'assistido', null), /conexao perdida/);
});
