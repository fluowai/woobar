<?php
/**
 * Harness offline de XML da NFC-e (sem certificado, sem assinatura, sem SEFAZ).
 *
 * Monta o XML com os mesmos builders do emitir (FiscalApi::preview) e valida
 * contra o XSD da NFC-e v4.00. Roda dois cenários:
 *   1. CRT 3 (Regime Normal) — Marques Informatica LTDA, Criciúma/SC
 *      (dados públicos do relatório fiscal-teste-sem-ecnpj.md; a IE real
 *      ainda é pendente do Paulo/contador — aqui vai um placeholder).
 *   2. CRT 1 (Simples Nacional) — bar de exemplo, para provar que o fluxo
 *      Simples (CSOSN 102) não quebrou.
 *
 * Uso: php tools/preview-nfce.php [--out-dir DIR] [--crt 1|3]
 * Saída: resumo JSON em stdout; exit 0 só se todos os cenários validarem
 * (valid === true). Com --out-dir, grava os XMLs montados em DIR.
 *
 * NUNCA emite nota real: não há certificado, assinatura nem chamada SEFAZ.
 */
declare(strict_types=1);

require __DIR__ . '/../vendor/autoload.php';

use Woobar\Fiscal\FiscalApi;

$outDir = null;
$onlyCrt = null;
foreach ($argv as $arg) {
    if (str_starts_with($arg, '--out-dir=')) {
        $outDir = substr($arg, strlen('--out-dir='));
    } elseif (str_starts_with($arg, '--crt=')) {
        $onlyCrt = (int) substr($arg, strlen('--crt='));
    }
}

$marques = [
    'razaosocial' => 'MARQUES INFORMATICA LTDA',
    'fantasia' => 'MARQUES INFORMATICA LTDA',
    'cnpj' => '04037752000188',
    // IE PENDENTE (Paulo/contador) — placeholder só para montar o XML offline.
    'ie' => '250000000',
    'crt' => 3,
    'siglaUF' => 'SC',
    'ambiente' => 2,
    'csc' => '',
    'cscid' => '',
    'endereco' => [
        'xLgr' => 'Rua Celestina Zilli Rovaris',
        'nro' => '311',
        'xCpl' => 'Sala 11',
        'xBairro' => 'Centro',
        'cMun' => 4204608,
        'xMun' => 'Criciúma',
        'UF' => 'SC',
        'CEP' => '88802210',
        'fone' => '484425050',
    ],
];

$barSimples = [
    'razaosocial' => 'BAR EXEMPLO SIMPLES LTDA',
    'fantasia' => 'BAR EXEMPLO',
    'cnpj' => '12345678000190',
    'ie' => '123456789',
    'crt' => 1,
    'siglaUF' => 'SP',
    'ambiente' => 2,
    'csc' => '',
    'cscid' => '',
    'endereco' => [
        'xLgr' => 'Av Paulista',
        'nro' => '1000',
        'xCpl' => null,
        'xBairro' => 'Bela Vista',
        'cMun' => 3550308,
        'xMun' => 'São Paulo',
        'UF' => 'SP',
        'CEP' => '01310100',
        'fone' => '1199999999',
    ],
];

$scenarios = [
    [
        'nome' => 'crt3-marques',
        'empresa' => $marques,
        'nota' => [
            'serie' => 1,
            'numero' => 1,
            'natOp' => 'VENDA AO CONSUMIDOR',
            // CST 00 + ICMS 17% (SC) — CSOSN NÃO pode aparecer em CRT 3.
            'itens' => [[
                'item' => 1, 'cProd' => '1', 'cEAN' => 'SEM GTIN',
                'descricao' => 'CABO HDMI 2M',
                'ncm' => '85444200', 'cfop' => '5102', 'unidade' => 'UN',
                'quantidade' => 2, 'valor_unitario' => 49.90, 'valor_total' => 99.80,
                'origem' => 0,
                'cst' => '00', 'mod_bc' => '3', 'v_bc' => 99.80,
                'p_icms' => 17.0, 'v_icms' => 16.97,
            ]],
            'pagamentos' => [['forma' => '01', 'valor' => 99.80]],
            'destinatario' => [],
        ],
    ],
    [
        'nome' => 'crt1-simples',
        'empresa' => $barSimples,
        'nota' => [
            'serie' => 1,
            'numero' => 1,
            'natOp' => 'VENDA AO CONSUMIDOR',
            'itens' => [[
                'item' => 1, 'cProd' => '1', 'cEAN' => 'SEM GTIN',
                'descricao' => 'Chopp Pilsen 500ml',
                'ncm' => '22030000', 'cfop' => '5102', 'unidade' => 'UN',
                'quantidade' => 2, 'valor_unitario' => 18.50, 'valor_total' => 37.00,
                'origem' => 0, 'csosn' => '102',
            ]],
            'pagamentos' => [['forma' => '01', 'valor' => 37.00]],
            'destinatario' => [],
        ],
    ],
];

$api = new FiscalApi();
$results = [];
$allValid = true;

foreach ($scenarios as $scenario) {
    $crt = (int) $scenario['empresa']['crt'];
    if ($onlyCrt !== null && $crt !== $onlyCrt) {
        continue;
    }
    try {
        $res = $api->preview(['empresa' => $scenario['empresa'], 'nota' => $scenario['nota']]);
    } catch (Throwable $e) {
        $res = [
            'status' => 'preview_erro',
            'codigo' => '1',
            'motivo' => $e->getMessage(),
            'xml' => null,
            'validacao' => ['valid' => false, 'xsd' => null, 'erros' => [$e->getMessage()]],
        ];
    }

    $xml = $res['xml'] ?? '';
    $entry = [
        'cenario' => $scenario['nome'],
        'crt' => $crt,
        'status' => $res['status'],
        'motivo' => $res['motivo'],
        'xsd' => $res['validacao']['xsd'] ?? null,
        'valido' => $res['validacao']['valid'] ?? null,
        'assinatura_pendente' => $res['validacao']['assinatura_pendente'] ?? null,
        'erros' => $res['validacao']['erros'] ?? [],
        'avisos' => $res['validacao']['avisos'] ?? [],
        'xml_bytes' => strlen($xml),
        'tem_csosn' => str_contains($xml, '<CSOSN>'),
        'tem_icms00' => str_contains($xml, '<ICMS00>'),
        'tem_icmssn' => str_contains($xml, '<ICMSSN'),
        'tem_infnfe_supl' => str_contains($xml, '<infNFeSupl>'),
    ];
    if ($outDir !== null && $xml !== '') {
        if (!is_dir($outDir)) {
            mkdir($outDir, 0750, true);
        }
        file_put_contents(rtrim($outDir, '/') . '/' . $scenario['nome'] . '.xml', $xml);
        $entry['xml_arquivo'] = rtrim($outDir, '/') . '/' . $scenario['nome'] . '.xml';
    }
    $results[] = $entry;
    if (($res['validacao']['valid'] ?? null) !== true) {
        $allValid = false;
    }
}

echo json_encode(
    ['harness' => 'preview-nfce', 'todos_validos' => $allValid, 'cenarios' => $results],
    JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES
) . PHP_EOL;

exit($allValid ? 0 : 1);
