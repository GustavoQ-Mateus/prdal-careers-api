const assert = require('node:assert/strict');
const test = require('node:test');
const { CurriculosService } = require('../dist/curriculos/curriculos.service');

function servico(vaga) {
  const prisma = {
    vaga: { findFirst: async () => vaga, findUnique: async () => vaga },
    perfilMestre: { findUnique: async () => ({ usuarioId: 'usuario-1' }) },
  };
  const ai = { analisarAts: async () => { throw new Error('nao deve chamar o ai-service'); } };
  return new CurriculosService(prisma, ai, {}, {}, {}, {}, {}, {});
}

const vagaBase = { id: 'vaga-1', usuarioId: 'usuario-1', estagio: 'ATIVA', keywords: [], keywordsStatus: 'PENDENTE' };

for (const extracao of ['PRONTAS', 'ERRO']) {
  test(`A4: extracao ${extracao} sem palavras-chave validas recusa na hora com codigo estavel`, async () => {
    const inicio = Date.now();

    const erro = await servico({ ...vagaBase, keywordsExtracao: extracao }).analisarAts('usuario-1', 'vaga-1').catch((e) => e);

    assert.ok(Date.now() - inicio < 1000, `levou ${Date.now() - inicio} ms`);
    assert.equal(erro.getStatus(), 400);
    assert.equal(erro.getResponse().codigo, 'palavras_chave_pendentes');
  });
}
