import React, { useEffect, useRef, useState } from 'react';
import { MapContainer, TileLayer, Marker, Popup, Polyline, useMap } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';
import L from 'leaflet';
import {
  TILE_PROVIDERS,
  TILE_ERRORS_BEFORE_FALLBACK,
  fallbackProvider,
  type TileProviderId,
} from '../lib/mapTiles';

// Fix for default marker icons in React Leaflet
// Using CDN URLs to avoid build issues with image imports
const iconUrl = 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-icon.png';
const iconRetinaUrl = 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-icon-2x.png';
const shadowUrl = 'https://unpkg.com/leaflet@1.7.1/dist/images/marker-shadow.png';

let DefaultIcon = L.icon({
    iconUrl: iconUrl,
    iconRetinaUrl: iconRetinaUrl,
    shadowUrl: shadowUrl,
    iconSize: [25, 41],
    iconAnchor: [12, 41],
    popupAnchor: [1, -34],
    shadowSize: [41, 41]
});

L.Marker.prototype.options.icon = DefaultIcon;

// Custom icons
const courierIcon = new L.Icon({
  iconUrl: 'https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-violet.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/0.7.7/images/marker-shadow.png',
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
  shadowSize: [41, 41]
});

const storeIcon = new L.Icon({
  iconUrl: 'https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-orange.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/0.7.7/images/marker-shadow.png',
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
  shadowSize: [41, 41]
});

const deliveryIcon = new L.Icon({
  iconUrl: 'https://raw.githubusercontent.com/pointhi/leaflet-color-markers/master/img/marker-icon-2x-green.png',
  shadowUrl: 'https://cdnjs.cloudflare.com/ajax/libs/leaflet/0.7.7/images/marker-shadow.png',
  iconSize: [25, 41],
  iconAnchor: [12, 41],
  popupAnchor: [1, -34],
  shadowSize: [41, 41]
});

interface Location {
  lat: number;
  lng: number;
  label?: string;
  type: 'store' | 'courier' | 'delivery';
  id?: string;
}

interface Route {
  from: { lat: number; lng: number };
  to: { lat: number; lng: number };
  color?: string;
}

interface DeliveryMapProps {
  locations: Location[];
  routes?: Route[];
  center?: { lat: number; lng: number };
  zoom?: number;
}

// Component to update map view when center changes
function MapUpdater({ center, zoom }: { center: { lat: number; lng: number }, zoom: number }) {
  const map = useMap();
  useEffect(() => {
    map.setView([center.lat, center.lng], zoom);
  }, [center, zoom, map]);
  return null;
}

export default function DeliveryMap({ locations, routes = [], center = { lat: -23.550520, lng: -46.633308 }, zoom = 13 }: DeliveryMapProps) {
  // Provedor de tiles com fallback automático: Esri (CDN) e, se os tiles
  // dele falharem repetidamente, OpenStreetMap direto. Se os dois
  // falharem, mostra um aviso em vez de deixar o mapa cinza e vazio.
  const [provider, setProvider] = useState<TileProviderId>('esri');
  const [tilesUnavailable, setTilesUnavailable] = useState(false);
  const errorCount = useRef(0);

  const handleTileError = () => {
    errorCount.current += 1;
    if (errorCount.current < TILE_ERRORS_BEFORE_FALLBACK) return;
    errorCount.current = 0;
    const next = fallbackProvider(provider);
    if (next) {
      setProvider(next);
    } else {
      setTilesUnavailable(true);
    }
  };

  const tiles = TILE_PROVIDERS[provider];

  return (
    <div className="relative h-full w-full rounded-2xl overflow-hidden border border-stone-200 shadow-inner">
      <MapContainer center={[center.lat, center.lng]} zoom={zoom} style={{ height: '100%', width: '100%' }}>
        <TileLayer
          key={provider}
          attribution={tiles.attribution}
          url={tiles.url}
          maxZoom={tiles.maxZoom}
          eventHandlers={{ tileerror: handleTileError }}
        />
        <MapUpdater center={center} zoom={zoom} />

        {locations.map((loc, idx) => (
          <Marker 
            key={idx} 
            position={[loc.lat, loc.lng]}
            icon={loc.type === 'store' ? storeIcon : loc.type === 'courier' ? courierIcon : deliveryIcon}
          >
            {loc.label && <Popup>{loc.label}</Popup>}
          </Marker>
        ))}

        {routes.map((route, idx) => (
          <Polyline 
            key={idx} 
            positions={[
              [route.from.lat, route.from.lng],
              [route.to.lat, route.to.lng]
            ]}
            pathOptions={{ color: route.color || 'blue', dashArray: '10, 10', weight: 3, opacity: 0.6 }}
          />
        ))}
      </MapContainer>
      {tilesUnavailable && (
        <div className="absolute inset-0 z-[1000] flex items-center justify-center bg-stone-100 px-4 text-center">
          <p className="text-sm text-stone-500">
            Mapa indisponível no momento — os marcadores e rotas continuam abaixo.
            Verifique a conexão e recarregue a página.
          </p>
        </div>
      )}
    </div>
  );
}
