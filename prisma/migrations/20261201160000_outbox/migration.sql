CREATE TABLE "eventos_saida" (
    "id" TEXT NOT NULL,
    "nome" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "correlacao_id" TEXT NOT NULL,
    "ocorrido_em" TIMESTAMP(3) NOT NULL,
    "publicado_em" TIMESTAMP(3),
    "reservado_ate" TIMESTAMP(3),
    "tentativas" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "eventos_saida_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "mensagens_processadas" (
    "mensagem_id" TEXT NOT NULL,
    "consumidor" TEXT NOT NULL,
    "processada_em" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "mensagens_processadas_pkey" PRIMARY KEY ("mensagem_id","consumidor")
);

CREATE INDEX "eventos_saida_publicado_em_ocorrido_em_idx" ON "eventos_saida"("publicado_em", "ocorrido_em");
