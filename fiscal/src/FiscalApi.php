<?php
declare(strict_types=1);

namespace Woobar\Fiscal;

use DateTime;
use DOMDocument;
use DOMXPath;
use NFePHP\Common\Certificate;
use NFePHP\NFe\Common\Standardize;
use NFePHP\NFe\Complements;
use NFePHP\NFe\Make;
use NFePHP\NFe\Tools;
use RuntimeException;
use Throwable;

class FiscalApi
{
    private const CSTAT_AUTORIZADA = ['100', '150'];
    private const CSTAT_DENEGADA = ['110', '301', '302', '303', '304', '305'];
    private const CSTAT_EVENTO_OK = ['135', '136', '155'];

    public function status(array $data): array
    {
        $tools = $this->tools($data);
        $response = $tools->sefazStatus();
        $std = (new Standardize($response))->toStd();
        $codigo = (string) ($std->cStat ?? 0);
        return [
            'status' => $codigo === '107' ? 'ok' : 'indisponivel',
            'codigo' => $codigo,
            'motivo' => (string) ($std->xMotivo ?? ''),
            'xml' => $response,
        ];
    }

    public function emitir(array $data): array
    {
        $empresa = $this->requireArray($data, 'empresa');
        $nota = $this->requireArray($data, 'nota');
        $this->requireField($nota, 'numero');
        $this->requireField($nota, 'itens');
        if (!is_array($nota['itens']) || count($nota['itens']) === 0) {
            throw new RuntimeException('nota.itens deve conter ao menos um item');
        }

        $tools = $this->tools($data);
        $tools->model('65');

        [$make] = $this->buildMake($empresa, $nota, $tools);
        $xml = $make->getXML();
        $xml = $this->withSupl($xml, $empresa, $make->getChave())['xml'];
        $xml = $tools->signNFe($xml);

        $ambiente = (int) ($empresa['ambiente'] ?? 2);
        $idLote = str_pad((string) random_int(1, 999999999), 15, '0', STR_PAD_LEFT);
        $response = $tools->sefazEnviaLote([$xml], $idLote, 1);
        $std = (new Standardize($response))->toStd();

        $loteStat = (string) ($std->cStat ?? '');
        if ($loteStat !== '104') {
            return [
                'status' => 'rejeitada',
                'codigo' => $loteStat,
                'motivo' => (string) ($std->xMotivo ?? 'Lote não processado pela SEFAZ'),
                'chave' => '',
                'protocolo' => '',
                'xml' => $response,
                'qrcode' => '',
                'ambiente' => $ambiente,
            ];
        }

        $infProt = $std->protNFe->infProt ?? null;
        if ($infProt === null) {
            return [
                'status' => 'erro',
                'codigo' => '0',
                'motivo' => 'Protocolo ausente na resposta da SEFAZ',
                'chave' => '',
                'protocolo' => '',
                'xml' => $response,
                'qrcode' => '',
                'ambiente' => $ambiente,
            ];
        }

        $cStat = (string) $infProt->cStat;
        $motivo = (string) ($infProt->xMotivo ?? '');
        $chave = (string) ($infProt->chNFe ?? '');
        $nProt = (string) ($infProt->nProt ?? '');

        $autorizada = in_array($cStat, self::CSTAT_AUTORIZADA, true);
        $authorizedXml = null;
        if ($autorizada) {
            $authorizedXml = Complements::toAuthorize($xml, $response);
            $this->storeXml($authorizedXml, $chave, $ambiente);
        }

        $status = $autorizada
            ? 'autorizada'
            : (in_array($cStat, self::CSTAT_DENEGADA, true) ? 'denegada' : 'rejeitada');

        return [
            'status' => $status,
            'codigo' => $cStat,
            'motivo' => $motivo,
            'chave' => $chave,
            'protocolo' => $nProt,
            'xml' => $authorizedXml,
            'qrcode' => $authorizedXml !== null ? $this->extractQrCode($authorizedXml) : '',
            'ambiente' => $ambiente,
        ];
    }

    public function preview(array $data): array
    {
        // Harness offline: monta o XML da NFC-e e valida contra o XSD, SEM
        // certificado, SEM assinatura e SEM envio à SEFAZ. Reusa os mesmos
        // builders do emitir (buildIde/buildEmit/buildDest/buildItens/buildPag).
        $empresa = $this->requireArray($data, 'empresa');
        $nota = $this->requireArray($data, 'nota');
        $this->requireField($nota, 'numero');
        $this->requireField($nota, 'itens');
        if (!is_array($nota['itens']) || count($nota['itens']) === 0) {
            throw new RuntimeException('nota.itens deve conter ao menos um item');
        }

        [$make, $chave] = $this->buildMake($empresa, $nota, null);
        $xml = $make->getXML();
        $supl = $this->withSupl($xml, $empresa, $chave);
        $xml = $supl['xml'];
        $validation = $this->validateXml($xml);

        $valid = $validation['valid'] === true;
        return [
            'status' => $valid ? 'preview_ok' : 'preview_invalido',
            'codigo' => $valid ? '0' : '1',
            'motivo' => $valid
                ? 'XML montado e válido contra o XSD (sem assinatura, sem SEFAZ)'
                : 'XML montado, mas inválido contra o XSD — ver validacao.erros',
            'chave' => $chave,
            'xml' => $xml,
            'qrcode' => $supl['qrcode'],
            'qr_preview' => $supl['preview'],
            'assinatura_pendente' => $validation['assinatura_pendente'] ?? true,
            'validacao' => $validation,
            'ambiente' => (int) ($empresa['ambiente'] ?? 2),
        ];
    }

    /**
     * Injeta <infNFeSupl> (QR Code NFC-e v2 + urlChave) no XML.
     * O Make::render() do sped-nfe v5 NÃO emite infNFeSupl — sem isto a
     * SEFAZ rejeita a NFC-e e o XSD exige infNFeSupl ou Signature no <NFe>.
     * O QR segue o leiaute v2: {url}?p={chave}|2|{tpAmb}|{cscId}|{hash},
     * hash = SHA1(chave + CSC). Sem CSC (preview), usa cscId 000000 e hash
     * de 'PREVIEW-SEM-CSC' — QR estruturalmente válido, sem valor fiscal
     * (a resposta marca qr_preview=true).
     * Retorna ['xml', 'qrcode', 'preview'].
     */
    private function withSupl(string $xml, array $empresa, string $chave): array
    {
        $tpAmb = (int) ($empresa['ambiente'] ?? 2);
        $uf = strtoupper((string) ($empresa['siglaUF'] ?? ''));
        $url = $this->consultaNfceUrl($uf, $tpAmb);
        $csc = (string) ($empresa['csc'] ?? '');
        $cscId = (string) ($empresa['cscid'] ?? '');
        $isPreview = $csc === '' || $cscId === '';
        if ($isPreview) {
            // Preview sem CSC: cscId 0 (único formato aceito pelo XSD além
            // de 1-999999) + hash de 'PREVIEW-SEM-CSC' — QR estruturalmente
            // válido, sem valor fiscal (resposta marca qr_preview=true).
            $hash = sha1($chave . 'PREVIEW-SEM-CSC');
            $qr = "{$url}?p={$chave}|2|{$tpAmb}|0|{$hash}";
        } else {
            $hash = sha1($chave . $csc);
            $qr = "{$url}?p={$chave}|2|{$tpAmb}|{$cscId}|{$hash}";
        }

        $dom = new DOMDocument();
        if (!@$dom->loadXML($xml)) {
            throw new RuntimeException('XML montado inválido (não parseável)');
        }
        $nfe = $dom->getElementsByTagName('NFe')->item(0);
        if ($nfe === null) {
            throw new RuntimeException('XML montado sem elemento raiz NFe');
        }
        $supl = $dom->createElement('infNFeSupl');
        $qrNode = $supl->appendChild($dom->createElement('qrCode'));
        $qrNode->appendChild($dom->createCDATASection($qr));
        $urlNode = $supl->appendChild($dom->createElement('urlChave'));
        $urlNode->appendChild($dom->createTextNode($url));
        $nfe->appendChild($supl);
        return ['xml' => (string) $dom->saveXML(), 'qrcode' => $qr, 'preview' => $isPreview];
    }

    /**
     * URL de consulta do QR Code da NFC-e por UF/ambiente, da tabela do
     * sped-nfe (storage/uri_consulta_nfce.json). Fallback: SC (caso em
     * pauta) e erro claro quando a UF não está na tabela.
     */
    private function consultaNfceUrl(string $uf, int $tpAmb): string
    {
        $file = __DIR__ . '/../vendor/nfephp-org/sped-nfe/storage/uri_consulta_nfce.json';
        $map = [];
        if (is_file($file)) {
            $map = json_decode((string) file_get_contents($file), true) ?: [];
        }
        $url = $map[(string) $tpAmb][$uf] ?? $map['1'][$uf] ?? null;
        if ($url === null && $uf === 'SC') {
            $url = $tpAmb === 1
                ? 'https://sat.sef.sc.gov.br/nfce/consulta'
                : 'https://hom.sat.sef.sc.gov.br/nfce/consulta';
        }
        if ($url === null || $url === '') {
            throw new RuntimeException("URL de consulta NFC-e não encontrada para UF {$uf} (ambiente {$tpAmb})");
        }
        if (!str_starts_with($url, 'http://') && !str_starts_with($url, 'https://')) {
            $url = 'https://' . $url;
        }
        return $url;
    }

    /**
     * Monta o documento completo (infNFe + ide + emit + dest + itens +
     * totais + transp + pag + infAdic) e devolve [Make, chave de acesso].
     * Compartilhado por emitir() e preview() — o XML é idêntico nos dois
     * caminhos; só muda o que acontece depois (assinar+enviar vs validar).
     */
    private function buildMake(array $empresa, array $nota, ?Tools $tools): array
    {
        $cUF = $tools !== null
            ? $tools->getcUF((string) $empresa['siglaUF'])
            : $this->cUF((string) ($empresa['siglaUF'] ?? ''));
        $cNF = str_pad((string) random_int(0, 99999999), 8, '0', STR_PAD_LEFT);
        $dhEmi = new DateTime('now');
        $chave = $this->buildChave($empresa, $nota, $cUF, $cNF, $dhEmi);
        $cDV = (int) substr($chave, -1);

        $make = new Make();
        $inf = new \stdClass();
        $inf->Id = 'NFe' . $chave;
        $inf->versao = (string) ($empresa['versao'] ?? '4.00');
        $make->taginfNFe($inf);

        $this->buildIde($make, $empresa, $nota, $cUF, $cNF, $dhEmi, $cDV);
        $this->buildEmit($make, $empresa);

        $dest = $nota['destinatario'] ?? null;
        if (is_array($dest) && count($dest) > 0) {
            $this->buildDest($make, $dest);
        }

        $this->buildItens($make, $nota['itens']);

        $icmstot = new \stdClass();
        $make->tagicmstot($icmstot);

        $transp = new \stdClass();
        $transp->modFrete = 9;
        $make->tagtransp($transp);

        $this->buildPag($make, $nota);

        if (!empty($nota['infAdic']) && is_array($nota['infAdic'])) {
            $infAdic = new \stdClass();
            $infAdic->infAdFisco = $nota['infAdic']['infAdFisco'] ?? null;
            $infAdic->infCpl = $nota['infAdic']['infCpl'] ?? null;
            $make->taginfadic($infAdic);
        }

        if (method_exists($make, 'monta')) {
            $make->monta();
        } else {
            $make->render();
        }
        return [$make, $chave];
    }

    /**
     * Chave de acesso (44 dígitos): cUF(2) + AAMM(4) + CNPJ(14) + mod(2) +
     * serie(3) + nNF(9) + tpEmis(1) + cNF(8) + cDV(1, módulo 11).
     * Emitente CPF: CPF com 3 zeros à esquerda (14 posições).
     */
    private function buildChave(array $empresa, array $nota, int $cUF, string $cNF, DateTime $dhEmi): string
    {
        $cnpj = preg_replace('/\D/', '', (string) ($empresa['cnpj'] ?? ''));
        if (strlen($cnpj) !== 14) {
            $cpf = preg_replace('/\D/', '', (string) ($empresa['cpf'] ?? ''));
            if (strlen($cpf) !== 11) {
                throw new RuntimeException('empresa.cnpj (14 dígitos) ou empresa.cpf (11 dígitos) é obrigatório');
            }
            $cnpj = '000' . $cpf;
        }
        $base = sprintf('%02d', $cUF)
            . $dhEmi->format('ym')
            . $cnpj
            . '65'
            . str_pad((string) ((int) ($nota['serie'] ?? 1)), 3, '0', STR_PAD_LEFT)
            . str_pad((string) ((int) $nota['numero']), 9, '0', STR_PAD_LEFT)
            . ((int) ($nota['tpEmis'] ?? 1))
            . $cNF;
        $soma = 0;
        $peso = 2;
        for ($i = strlen($base) - 1; $i >= 0; $i--) {
            $soma += ((int) $base[$i]) * $peso;
            $peso = $peso === 9 ? 2 : $peso + 1;
        }
        $dv = 11 - ($soma % 11);
        if ($dv >= 10) {
            $dv = 0;
        }
        return $base . $dv;
    }

    public function cancelar(array $data): array
    {
        $empresa = $this->requireArray($data, 'empresa');
        $chave = (string) ($data['chave'] ?? '');
        $justificativa = trim((string) ($data['justificativa'] ?? ''));
        $protocolo = (string) ($data['protocolo'] ?? '');

        if (strlen($chave) !== 44) {
            throw new RuntimeException('chave deve conter 44 dígitos');
        }
        if (mb_strlen($justificativa) < 15 || mb_strlen($justificativa) > 255) {
            throw new RuntimeException('justificativa deve ter entre 15 e 255 caracteres');
        }
        if ($protocolo === '') {
            throw new RuntimeException('protocolo de autorização é obrigatório');
        }

        $tools = $this->tools($data);
        $tools->model('65');
        $response = $tools->sefazCancela($chave, $justificativa, $protocolo);
        $std = (new Standardize($response))->toStd();

        $eventoStat = (string) ($std->cStat ?? '');
        if ($eventoStat !== '128') {
            return [
                'status' => 'rejeitada',
                'codigo' => $eventoStat,
                'motivo' => (string) ($std->xMotivo ?? 'Evento não processado'),
                'protocolo' => '',
                'xml' => $response,
            ];
        }

        $infEvento = $std->retEvento->infEvento ?? null;
        if ($infEvento === null) {
            throw new RuntimeException('Retorno do evento de cancelamento ausente');
        }
        $cStat = (string) $infEvento->cStat;
        $ok = in_array($cStat, self::CSTAT_EVENTO_OK, true);

        $eventXml = null;
        if ($ok) {
            $eventXml = Complements::toAuthorize($tools->lastRequest, $response);
        }

        return [
            'status' => $ok ? 'cancelada' : 'rejeitada',
            'codigo' => $cStat,
            'motivo' => (string) ($infEvento->xMotivo ?? ''),
            'protocolo' => (string) ($infEvento->nProt ?? ''),
            'xml' => $eventXml ?? $response,
        ];
    }

    public function inutilizar(array $data): array
    {
        $empresa = $this->requireArray($data, 'empresa');
        $serie = (int) ($data['serie'] ?? 1);
        $ini = (int) ($data['numero_inicial'] ?? 0);
        $fim = (int) ($data['numero_final'] ?? 0);
        $justificativa = trim((string) ($data['justificativa'] ?? ''));
        $ambiente = (int) ($empresa['ambiente'] ?? 2);

        if ($ini < 1 || $fim < $ini) {
            throw new RuntimeException('Faixa de numeração inválida');
        }
        if (mb_strlen($justificativa) < 15 || mb_strlen($justificativa) > 255) {
            throw new RuntimeException('justificativa deve ter entre 15 e 255 caracteres');
        }

        $tools = $this->tools($data);
        $tools->model('65');
        $response = $tools->sefazInutiliza($serie, $ini, $fim, $justificativa, $ambiente);
        $std = (new Standardize($response))->toStd();

        $codigo = (string) ($std->cStat ?? '');
        $ok = $codigo === '102';

        return [
            'status' => $ok ? 'inutilizada' : 'rejeitada',
            'codigo' => $codigo,
            'motivo' => (string) ($std->xMotivo ?? ''),
            'xml' => $response,
        ];
    }

    private function tools(array $data): Tools
    {
        $empresa = $this->requireArray($data, 'empresa');
        foreach (['razaosocial', 'cnpj', 'siglaUF'] as $field) {
            $this->requireField($empresa, $field);
        }
        $certificado = $this->requireArray($data, 'certificado');
        $this->requireField($certificado, 'pfx_base64');
        $this->requireField($certificado, 'senha');

        $pfx = base64_decode((string) $certificado['pfx_base64'], true);
        if ($pfx === false || $pfx === '') {
            throw new RuntimeException('certificado.pfx_base64 inválido');
        }

        $config = [
            'atualizacao' => date('Y-m-d H:i:s'),
            'tpAmb' => (int) ($empresa['ambiente'] ?? 2),
            'razaosocial' => (string) $empresa['razaosocial'],
            'cnpj' => preg_replace('/\D/', '', (string) $empresa['cnpj']),
            'siglaUF' => strtoupper((string) $empresa['siglaUF']),
            'schemes' => (string) ($empresa['schemes'] ?? 'PL_009_V4'),
            'versao' => (string) ($empresa['versao'] ?? '4.00'),
            'tokenIBPT' => (string) ($empresa['tokenIBPT'] ?? ''),
            'CSC' => (string) ($empresa['csc'] ?? ''),
            'CSCid' => (string) ($empresa['cscid'] ?? ''),
            'proxyConf' => [
                'proxyIp' => '',
                'proxyPort' => '',
                'proxyUser' => '',
                'proxyPass' => '',
            ],
        ];

        return new Tools(json_encode($config), Certificate::readPfx($pfx, (string) $certificado['senha']));
    }

    private function buildIde(Make $make, array $empresa, array $nota, int $cUF, string $cNF, DateTime $dhEmi, int $cDV): void
    {
        $endereco = is_array($empresa['endereco'] ?? null) ? $empresa['endereco'] : [];
        $cMunFG = (int) ($nota['cMunFG'] ?? ($endereco['cMun'] ?? 0));
        if ($cMunFG <= 0) {
            throw new RuntimeException('endereco.cMun do emitente é obrigatório');
        }

        $std = new \stdClass();
        $std->cUF = $cUF;
        $std->cNF = $cNF;
        $std->natOp = (string) ($nota['natOp'] ?? 'VENDA AO CONSUMIDOR');
        $std->mod = 65;
        $std->serie = (int) ($nota['serie'] ?? 1);
        $std->nNF = (int) $nota['numero'];
        $std->dhEmi = $dhEmi->format('Y-m-d\TH:i:sP');
        $std->dhSaiEnt = null;
        $std->tpNF = (int) ($nota['tpNF'] ?? 1);
        $std->idDest = 1;
        $std->cMunFG = $cMunFG;
        $std->tpImp = (int) ($nota['tpImp'] ?? 4);
        $std->tpEmis = (int) ($nota['tpEmis'] ?? 1);
        $std->cDV = $cDV;
        $std->tpAmb = (int) ($empresa['ambiente'] ?? 2);
        $std->finNFe = (int) ($nota['finNFe'] ?? 1);
        $std->indFinal = 1;
        $std->indPres = (int) ($nota['indPres'] ?? 1);
        $std->procEmi = (int) ($nota['procEmi'] ?? 0);
        $std->verProc = (string) ($nota['verProc'] ?? 'Woobar 1.0');
        $std->dhCont = null;
        $std->xJust = null;
        $make->tagIde($std);
    }

    private function buildEmit(Make $make, array $empresa): void
    {
        $std = new \stdClass();
        $std->xNome = (string) $empresa['razaosocial'];
        $std->xFant = (string) ($empresa['fantasia'] ?? $empresa['razaosocial']);
        $std->IE = (string) ($empresa['ie'] ?? '');
        if ($std->IE === '') {
            throw new RuntimeException('empresa.ie é obrigatório');
        }
        if (!empty($empresa['im'])) {
            $std->IM = (string) $empresa['im'];
        }
        if (!empty($empresa['cnae'])) {
            $std->CNAE = (string) $empresa['cnae'];
        }
        $std->CRT = (int) ($empresa['crt'] ?? 1);
        $cnpj = preg_replace('/\D/', '', (string) $empresa['cnpj']);
        if ($cnpj !== '' && $cnpj !== null) {
            $std->CNPJ = $cnpj;
        } else {
            $cpf = preg_replace('/\D/', '', (string) ($empresa['cpf'] ?? ''));
            if ($cpf === '' || $cpf === null) {
                throw new RuntimeException('empresa.cnpj ou empresa.cpf é obrigatório');
            }
            $std->CPF = $cpf;
        }
        $make->tagemit($std);

        $end = $empresa['endereco'] ?? null;
        if (!is_array($end)) {
            throw new RuntimeException('empresa.endereco é obrigatório');
        }
        foreach (['xLgr', 'nro', 'xBairro', 'cMun', 'xMun', 'UF', 'CEP'] as $field) {
            // $end JÁ é o array endereco — a chave é o campo, não "endereco.<campo>".
            $this->requireField($end, $field);
        }
        $ender = new \stdClass();
        $ender->xLgr = (string) $end['xLgr'];
        $ender->nro = (string) $end['nro'];
        $ender->xCpl = !empty($end['xCpl']) ? (string) $end['xCpl'] : null;
        $ender->xBairro = (string) $end['xBairro'];
        $ender->cMun = (int) $end['cMun'];
        $ender->xMun = (string) $end['xMun'];
        $ender->UF = strtoupper((string) $end['UF']);
        $ender->CEP = preg_replace('/\D/', '', (string) $end['CEP']);
        $ender->cPais = (int) ($end['cPais'] ?? 1058);
        $ender->xPais = (string) ($end['xPais'] ?? 'Brasil');
        if (!empty($end['fone'])) {
            $ender->fone = preg_replace('/\D/', '', (string) $end['fone']);
        }
        $make->tagenderemit($ender);
    }

    private function buildDest(Make $make, array $dest): void
    {
        $std = new \stdClass();
        $std->xNome = (string) ($dest['nome'] ?? 'CONSUMIDOR');
        $cnpj = preg_replace('/\D/', '', (string) ($dest['cnpj'] ?? ''));
        $cpf = preg_replace('/\D/', '', (string) ($dest['cpf'] ?? ''));
        if ($cnpj !== '' && $cnpj !== null) {
            $std->CNPJ = $cnpj;
        } elseif ($cpf !== '' && $cpf !== null) {
            $std->CPF = $cpf;
        }
        $std->indIEDest = (int) ($dest['indIEDest'] ?? ($cnpj ? 9 : 9));
        if (!empty($dest['ie'])) {
            $std->IE = (string) $dest['ie'];
        }
        if (!empty($dest['email'])) {
            $std->email = (string) $dest['email'];
        }
        $make->tagdest($std);

        $end = $dest['endereco'] ?? null;
        if (is_array($end) && isset($end['xLgr'])) {
            $ender = new \stdClass();
            $ender->xLgr = (string) $end['xLgr'];
            $ender->nro = (string) ($end['nro'] ?? 'S/N');
            $ender->xCpl = !empty($end['xCpl']) ? (string) $end['xCpl'] : null;
            $ender->xBairro = (string) ($end['xBairro'] ?? '');
            $ender->cMun = (int) ($end['cMun'] ?? 0);
            $ender->xMun = (string) ($end['xMun'] ?? '');
            $ender->UF = strtoupper((string) ($end['UF'] ?? ''));
            $ender->CEP = preg_replace('/\D/', '', (string) ($end['CEP'] ?? '00000000'));
            $ender->cPais = (int) ($end['cPais'] ?? 1058);
            $ender->xPais = (string) ($end['xPais'] ?? 'Brasil');
            if (!empty($end['fone'])) {
                $ender->fone = preg_replace('/\D/', '', (string) $end['fone']);
            }
            $make->tagenderdest($ender);
        }
    }

    private function buildItens(Make $make, array $itens): void
    {
        $n = 0;
        foreach ($itens as $raw) {
            if (!is_array($raw)) {
                continue;
            }
            $n++;
            $item = (int) ($raw['item'] ?? $n);
            $qtd = (float) ($raw['quantidade'] ?? 0);
            $vUnit = (float) ($raw['valor_unitario'] ?? 0);
            $vProd = round((float) ($raw['valor_total'] ?? ($qtd * $vUnit)), 2);

            $prod = new \stdClass();
            $prod->item = $item;
            $prod->cProd = (string) ($raw['cProd'] ?? $item);
            $prod->cEAN = (string) ($raw['cEAN'] ?? 'SEM GTIN');
            $prod->xProd = (string) ($raw['descricao'] ?? '');
            if ($prod->xProd === '') {
                throw new RuntimeException("itens[{$item}].descricao é obrigatório");
            }
            $prod->NCM = preg_replace('/\D/', '', (string) ($raw['ncm'] ?? ''));
            if ($prod->NCM === '' || $prod->NCM === null || strlen($prod->NCM) !== 8) {
                throw new RuntimeException("itens[{$item}].ncm deve ter 8 dígitos");
            }
            $prod->CFOP = preg_replace('/\D/', '', (string) ($raw['cfop'] ?? ''));
            if ($prod->CFOP === '' || $prod->CFOP === null || strlen($prod->CFOP) !== 4) {
                throw new RuntimeException("itens[{$item}].cfop deve ter 4 dígitos");
            }
            $prod->uCom = strtoupper((string) ($raw['unidade'] ?? 'UN'));
            $prod->qCom = $qtd;
            $prod->vUnCom = $vUnit;
            $prod->vProd = $vProd;
            $prod->cEANTrib = (string) ($raw['cEANTrib'] ?? 'SEM GTIN');
            $prod->uTrib = strtoupper((string) ($raw['unidade'] ?? 'UN'));
            $prod->qTrib = $qtd;
            $prod->vUnTrib = $vUnit;
            if (!empty($raw['vDesc'])) {
                $prod->vDesc = round((float) $raw['vDesc'], 2);
            }
            if (!empty($raw['vFrete'])) {
                $prod->vFrete = round((float) $raw['vFrete'], 2);
            }
            $prod->indTot = (int) ($raw['indTot'] ?? 1);
            $make->tagprod($prod);

            if (!empty($raw['infAdProd'])) {
                $ad = new \stdClass();
                $ad->item = $item;
                $ad->infAdProd = (string) $raw['infAdProd'];
                $make->taginfAdProd($ad);
            }

            $imposto = new \stdClass();
            $imposto->item = $item;
            $imposto->vTotTrib = (float) ($raw['vTotTrib'] ?? 0);
            $make->tagimposto($imposto);

            $orig = (int) ($raw['origem'] ?? 0);
            $csosn = (string) ($raw['csosn'] ?? '');
            $cst = (string) ($raw['cst'] ?? '');

            if ($csosn !== '') {
                $icms = new \stdClass();
                $icms->item = $item;
                $icms->orig = $orig;
                $icms->CSOSN = $csosn;
                $icms->pCredSN = (float) ($raw['p_cred_sn'] ?? 0);
                $icms->vCredICMSSN = (float) ($raw['v_cred_sn'] ?? 0);
                $icms->modBCST = null;
                $icms->pMVAST = null;
                $icms->pRedBCST = null;
                $icms->vBCST = null;
                $icms->pICMSST = null;
                $icms->vICMSST = null;
                $icms->vBCFCPST = null;
                $icms->pFCPST = null;
                $icms->vFCPST = null;
                $icms->vBCSTRet = null;
                $icms->pST = null;
                $icms->vICMSSTRet = null;
                $icms->vBCFCPSTRet = null;
                $icms->pFCPSTRet = null;
                $icms->vFCPSTRet = null;
                $icms->modBC = null;
                $icms->vBC = null;
                $icms->pRedBC = null;
                $icms->pICMS = null;
                $icms->vICMS = null;
                $icms->pRedBCEfet = null;
                $icms->vBCEfet = null;
                $icms->pICMSEfet = null;
                $icms->vICMSEfet = null;
                $icms->vICMSSubstituto = null;
                $make->tagICMSSN($icms);
            } else {
                $icms = new \stdClass();
                $icms->item = $item;
                $icms->orig = $orig;
                $icms->CST = $cst !== '' ? $cst : '00';
                $icms->modBC = (string) ($raw['mod_bc'] ?? '3');
                $icms->vBC = (float) ($raw['v_bc'] ?? $vProd);
                $icms->pRedBC = null;
                $icms->pICMS = (float) ($raw['p_icms'] ?? 0);
                $icms->vICMS = (float) ($raw['v_icms'] ?? 0);
                $icms->pFCP = null;
                $icms->vFCP = null;
                $icms->vBCFCP = null;
                $make->tagICMS($icms);
            }

            $pis = new \stdClass();
            $pis->item = $item;
            $pis->CST = (string) ($raw['cst_pis'] ?? '99');
            // PISOutr (CST 99) exige vBC antes de vPIS no XSD — sem base
            // informada, emite 0.00 (sem PIS calculado), nunca omite vBC.
            $pis->vBC = isset($raw['v_bc_pis']) ? (float) $raw['v_bc_pis'] : 0.0;
            $pis->pPIS = isset($raw['p_pis']) ? (float) $raw['p_pis'] : 0.0;
            $pis->vPIS = (float) ($raw['v_pis'] ?? 0);
            $pis->qBCProd = null;
            $pis->vAliqProd = null;
            $make->tagPIS($pis);

            $cofins = new \stdClass();
            $cofins->item = $item;
            $cofins->CST = (string) ($raw['cst_cofins'] ?? '99');
            $cofins->vBC = isset($raw['v_bc_cofins']) ? (float) $raw['v_bc_cofins'] : 0.0;
            $cofins->pCOFINS = isset($raw['p_cofins']) ? (float) $raw['p_cofins'] : 0.0;
            $cofins->vCOFINS = (float) ($raw['v_cofins'] ?? 0);
            $cofins->qBCProd = null;
            $cofins->vAliqProd = null;
            $make->tagCOFINS($cofins);
        }
    }

    private function buildPag(Make $make, array $nota): void
    {
        $pagamentos = $nota['pagamentos'] ?? [];
        if (!is_array($pagamentos) || count($pagamentos) === 0) {
            throw new RuntimeException('nota.pagamentos é obrigatório');
        }

        $pag = new \stdClass();
        $pag->vTroco = (float) ($nota['vTroco'] ?? 0);
        $make->tagpag($pag);

        $somado = 0.0;
        foreach ($pagamentos as $raw) {
            if (!is_array($raw)) {
                continue;
            }
            $det = new \stdClass();
            $det->indPag = (string) ($raw['indPag'] ?? '0');
            if (!empty($raw['descricao'])) {
                $det->xPag = (string) $raw['descricao'];
            }
            $det->tPag = (string) ($raw['forma'] ?? '01');
            $det->vPag = round((float) ($raw['valor'] ?? 0), 2);
            $somado += $det->vPag;
            $make->tagdetpag($det);
        }

        if ($somado <= 0) {
            throw new RuntimeException('Soma dos pagamentos deve ser maior que zero');
        }
    }

    /**
     * Código IBGE da UF (cUF) sem depender do Tools/certificado.
     * Usado pelo preview; o emitir continua usando Tools::getcUF.
     */
    private function cUF(string $siglaUF): int
    {
        $map = [
            'AC' => 12, 'AL' => 27, 'AP' => 16, 'AM' => 13, 'BA' => 29,
            'CE' => 23, 'DF' => 53, 'ES' => 32, 'GO' => 52, 'MA' => 21,
            'MT' => 51, 'MS' => 50, 'MG' => 31, 'PA' => 15, 'PB' => 25,
            'PR' => 41, 'PE' => 26, 'PI' => 22, 'RJ' => 33, 'RN' => 24,
            'RS' => 43, 'RO' => 11, 'RR' => 14, 'SC' => 42, 'SP' => 35,
            'SE' => 28, 'TO' => 17,
        ];
        $code = $map[strtoupper(trim($siglaUF))] ?? 0;
        if ($code === 0) {
            throw new RuntimeException("empresa.siglaUF inválida: {$siglaUF}");
        }
        return $code;
    }

    private function findNfeXsd(): ?string
    {
        // sped-nfe v5 guarda os XSDs em vendor/.../schemes/PL_009_V4 (não "schemas").
        $base = __DIR__ . '/../vendor/nfephp-org/sped-nfe/schemes';
        foreach ([
            $base . '/PL_009_V4/nfe_v4.00.xsd',
            $base . '/PL_010_V1.30/nfe_v4.00.xsd',
            $base . '/PL_010_V1.21/nfe_v4.00.xsd',
            $base . '/PL_010_V1/nfe_v4.00.xsd',
        ] as $candidate) {
            if (is_file($candidate)) {
                return $candidate;
            }
        }
        foreach (glob($base . '/*/nfe_v4.00.xsd') ?: [] as $found) {
            return $found;
        }
        return null;
    }

    /**
     * Valida o XML (não assinado) contra o XSD da NFC-e v4.00 do sped-nfe.
     * O XSD exige <Signature> no <NFe> — a assinatura só existe após o
     * signNFe com o A1, então a ausência dela é esperada no preview e vai
     * para `avisos` (assinatura_pendente=true) em vez de invalidar.
     * Retorna valid=null quando o XSD não existe no vendor.
     */
    private function validateXml(string $xml): array
    {
        $xsd = $this->findNfeXsd();
        if ($xsd === null) {
            return [
                'valid' => null,
                'xsd' => null,
                'assinatura_pendente' => true,
                'erros' => ['XSD da NFC-e não encontrado no vendor (schemes) — validação ignorada'],
                'avisos' => [],
            ];
        }

        libxml_use_internal_errors(true);
        $dom = new DOMDocument();
        if (!$dom->loadXML($xml)) {
            $errors = array_map(
                static fn ($e) => trim((string) $e->message),
                libxml_get_errors()
            );
            libxml_clear_errors();
            return ['valid' => false, 'xsd' => basename($xsd), 'assinatura_pendente' => true, 'erros' => $errors, 'avisos' => []];
        }
        $valid = $dom->schemaValidate($xsd);
        $allErrors = array_map(
            static fn ($e) => trim((string) $e->message),
            libxml_get_errors()
        );
        libxml_clear_errors();
        // A assinatura (A1) só é aplicada no emitir — no preview ela falta
        // por desenho. Qualquer outro erro invalida o XML.
        $avisos = [];
        $erros = [];
        foreach ($allErrors as $error) {
            if (preg_match('/Missing child element.*Signature/', $error)) {
                $avisos[] = 'Assinatura ausente (esperado no preview — o XML é assinado no emitir com o certificado A1)';
            } else {
                $erros[] = $error;
            }
        }
        return [
            'valid' => $valid || count($erros) === 0,
            'xsd' => basename($xsd),
            'assinatura_pendente' => true,
            'erros' => $erros,
            'avisos' => $avisos,
        ];
    }

    private function storeXml(string $xml, string $chave, int $ambiente): void
    {
        if ($chave === '') {
            return;
        }
        $dir = rtrim((string) (getenv('FISCAL_STORAGE') ?: __DIR__ . '/../storage'), '/\\')
            . '/a' . $ambiente;
        if (!is_dir($dir)) {
            @mkdir($dir, 0750, true);
        }
        @file_put_contents($dir . '/' . $chave . '.xml', $xml);
    }

    private function extractQrCode(string $xml): string
    {
        $dom = new DOMDocument();
        if (!@$dom->loadXML($xml)) {
            return '';
        }
        $xpath = new DOMXPath($dom);
        $node = $xpath->query('//qrCode')->item(0);
        return $node !== null ? (string) $node->textContent : '';
    }

    private function requireArray(array $data, string $key): array
    {
        $value = $data[$key] ?? null;
        if (!is_array($value)) {
            throw new RuntimeException("Campo obrigatório ausente: {$key}");
        }
        return $value;
    }

    private function requireField(array $data, string $key): void
    {
        $value = $data[$key] ?? null;
        if ($value === null || $value === '') {
            throw new RuntimeException("Campo obrigatório ausente: {$key}");
        }
    }
}
