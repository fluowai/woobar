// Provedores de tiles do mapa de delivery (sem chave, sem serviço pago).
//
// Primário: Esri World Street Map — CDN da ArcGIS, gratuito e sem chave, feito
// para embutir em aplicações. Verificado em 2026-12-11: tiles reais (46 KB,
// 251 tons) no centro padrão do mapa (São Paulo, zoom 13) e em Londres.
// Fallback: OpenStreetMap direto (o provedor atual) — também verificado
// (tile real de 42 KB). O servidor de tiles do OSM é mantido por doações e a
// política de uso dele desaconselha o uso direto em produção, por isso ele
// fica como fallback e não como primário.
//
// CARTO FOI TESTADO E REJEITADO (2026-12-11): `light_all`, `dark_all` e
// `voyager` em basemaps.cartocdn.com retornam HTTP 200 mas o MESMO tile
// quase em branco (2.049 bytes, md5 idêntico) para qualquer coordenada,
// zoom ou estilo — São Paulo, Londres e Brasil z5 devolvem o mesmo arquivo.
// Ou seja: com CARTO o mapa continuaria "cinza". Sem Google Maps (sem chave).

export type TileProviderId = 'esri' | 'osm';

export interface TileProvider {
  id: TileProviderId;
  label: string;
  url: string;
  attribution: string;
  maxZoom: number;
}

export const TILE_PROVIDERS: Record<TileProviderId, TileProvider> = {
  esri: {
    id: 'esri',
    label: 'Esri World Street Map',
    // Atenção à ordem: o endpoint ArcGIS espera /tile/{z}/{y}/{x}
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    attribution:
      'Tiles &copy; Esri &mdash; Source: Esri, DeLorme, NAVTEQ, USGS, Intermap, iPC, NRCAN, Esri Japan, METI, Esri China (Hong Kong), Esri (Thailand), MapmyIndia, &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors, and the GIS User Community',
    maxZoom: 19,
  },
  osm: {
    id: 'osm',
    label: 'OpenStreetMap',
    url: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution:
      '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors',
    maxZoom: 19,
  },
};

/** Próximo provedor em caso de falha do atual; null quando não há mais fallback. */
export function fallbackProvider(current: TileProviderId): TileProviderId | null {
  return current === 'esri' ? 'osm' : null;
}

/**
 * Quantidade de erros de tile que dispara a troca de provedor. Um único erro
 * pode ser um tile avulso (ex.: fora da cobertura); só trocamos após erros
 * repetidos, para não trocar o mapa inteiro por um 404 isolado.
 */
export const TILE_ERRORS_BEFORE_FALLBACK = 3;
