# Fiscal Sidecar (sped-nfe)

Microserviço PHP interno responsável pela emissão de **NFC-e (modelo 65)** usando a
biblioteca [nfephp-org/sped-nfe](https://github.com/nfephp-org/sped-nfe). Roda na mesma
stack autohospedada (docker-compose) e **não expõe porta para fora da rede interna** — o
Node (Woobar) fala com ele via HTTP autenticado por `FISCAL_TOKEN`.

## Endpoints

Todos (exceto `/health`) exigem o header `X-Fiscal-Token` = variável `FISCAL_TOKEN` e
método `POST` com JSON.

| Rota | Descrição |
|---|---|
| `GET /health` | Healthcheck (sem autenticação) |
| `POST /status` | Status do serviço da SEFAZ (`empresa` + `certificado`) |
| `POST /nfce/emitir` | Monta, assina (A1), gera QR Code e envia síncrono → XML protocolado |
| `POST /nfce/preview` | **Harness offline**: monta o XML e valida contra o XSD, SEM certificado, SEM assinatura e SEM envio à SEFAZ (`empresa` + `nota`, sem `certificado`) |
| `POST /nfce/cancelar` | Evento de cancelamento (chave + protocolo + justificativa ≥ 15) |
| `POST /nfce/inutilizar` | Inutilização de faixa de numeração |

## Payload comum

```json
{
  "empresa": {
    "razaosocial": "BAR EXEMPLO LTDA",
    "cnpj": "12345678000190",
    "ie": "123456789",
    "crt": 1,
    "siglaUF": "SP",
    "ambiente": 2,
    "csc": "TOKEN_CSC_DA_SEFAZ",
    "cscid": "000001",
    "schemes": "PL_009_V4",
    "endereco": {
      "xLgr": "Rua A", "nro": "100", "xBairro": "Centro",
      "cMun": 3550308, "xMun": "São Paulo", "UF": "SP", "CEP": "01001000",
      "fone": "1199999999"
    }
  },
  "certificado": { "pfx_base64": "<base64 do .pfx>", "senha": "senha_do_a1" }
}
```

`nota` de `/nfce/emitir`:

```json
{
  "serie": 1, "numero": 123,
  "natOp": "VENDA AO CONSUMIDOR",
  "itens": [
    { "descricao": "Chopp Artesanal 500ml", "ncm": "22030000", "cfop": "5102",
      "unidade": "UN", "quantidade": 2, "valor_unitario": 18.5,
      "origem": 0, "csosn": "102" }
  ],
  "pagamentos": [ { "forma": "01", "valor": 37.0 } ],
  "destinatario": {}
}
```

`crt: 1` (Simples) usa `csosn` por item; demais regimes usam `cst` + `p_icms`/`v_icms`.

## Preview offline (`POST /nfce/preview`) — sem certificado, sem SEFAZ

Monta o XML da NFC-e com os mesmos builders do `/nfce/emitir` e valida
contra o XSD da NFC-e v4.00 do sped-nfe. Não assina, não envia nada.
Payload: `empresa` + `nota` (mesmo formato do emitir), **sem `certificado`**.
Resposta: `status` (`preview_ok` | `preview_invalido`), `xml` (não assinado),
`validacao` (`valid`, `xsd`, `erros`).

O Node escolhe o grupo de imposto pelo CRT das settings (`server/src/services/fiscal.ts`,
`mapFiscalTaxGroup`): CRT 1/2 → `csosn` do produto (default `102`); CRT 3 →
`cst` do produto (default `00`) + `p_icms`/`v_icms`/`v_bc` (`icms_rate` do
produto, default 17% SC — confirmar com o contador por produto/UF).

A validação considera o XML válido quando o único desvio do XSD é a
`<Signature>` ausente (a assinatura só existe após `signNFe` com o A1, no
`/nfce/emitir`); qualquer outro erro invalida. A resposta traz
`assinatura_pendente: true` e o aviso correspondente em `validacao.avisos`.

Bugs latentes corrigidos junto (o `/nfce/emitir` nunca tinha conseguido
montar um XML — nenhum deles aparecia sem certificado para testar):
`buildEmit` validava `endereco.xLgr` no array errado (sempre 400);
`taginfNFe` nunca era chamada (o `Make` exigia a chave de acesso — agora
`buildChave` gera os 44 dígitos com cDV módulo 11 e `buildMake` é
compartilhado por emitir/preview); `infNFeSupl`/QR Code nunca era emitido
(agora `withSupl` injeta o QR v2 `{url}?p={chave}|2|{tpAmb}|{cscId}|{hash}`,
hash = SHA1(chave + CSC), URL por UF/ambiente da tabela do sped-nfe);
PIS/COFINS CST 99 omitiam `vBC` e o XSD rejeitava o `vPIS` órfão (agora
`vBC`/`pPIS` default 0.00 quando não informados).

Harness CLI (roda no container do fiscal ou local com `composer install`):

```bash
php tools/preview-nfce.php [--out-dir DIR] [--crt 1|3]
# exit 0 só se todos os cenários validarem contra o XSD
```

Cenários: `crt3-marques` (Marques Informatica LTDA, CRT 3, SC — IE real pendente
do Paulo/contador, placeholder no script) e `crt1-simples` (CSOSN 102).

## Respostas

Sempre JSON com `status` (`autorizada` | `denegada` | `rejeitada` | `cancelada` |
`inutilizada` | `ok` | `erro`), `codigo` (cStat), `motivo`, e na emissão:
`chave`, `protocolo`, `xml` (procNFe), `qrcode` (URL do QR Code v3/v2).

XMLs autorizados são gravados em `FISCAL_STORAGE` (`/app/storage/a{ambiente}/{chave}.xml`).

## Desenvolvimento local

```bash
cd fiscal
composer install
FISCAL_TOKEN=devtoken php -S localhost:8080 -t public
# testar:
curl -s http://localhost:8080/health
```

## Docker

Build e execução acontecem pelo `docker-compose.yml` da raiz (serviço `fiscal`).
A porta 8080 só é `expose` (rede interna), nunca `ports`.

## Pré-requisitos para homologação/produção

1. Certificado digital **A1** (.pfx) do emitente.
2. **CSC** + **CSC ID** junto à SEFAZ do estado (obrigatório para o QR Code da NFC-e).
3. Dados fiscais: CNPJ, IE, regime (CRT), código do município (IBGE), CSC.
4. Confirmar a URL de consulta QR Code do seu estado em
   `vendor/nfephp-org/sped-nfe/storage/wsnfe_4.00_mod65.xml`.
5. `schemes`: `PL_009_V4` (padrão) ou `PL_010_V1.30` conforme exigência da UF (RTC).
