/**
 * Copied from jsnielsendk/sejl-sikkert-app@58056c45ebf0fd0af913325528f8a61fc6656402
 * Source: src/weather/types.ts
 * WindVector.gustSpeed follows jsnielsendk/sejl-sikkert-app@636e5f2efd630e252cb0b08319fa310ba8bee647
 * (PR #161, pending merge).
 * ForecastSample.waterLevel is packed from DKSS sea-mean-deviation for Plus Fase 1c.
 */

export type SpeedUnit = 'm/s' | 'kn';

/** Meteorological wind: direction is where the wind comes FROM, degrees true. */
export type WindVector = {
  directionDegrees: number;
  speed: number;
  unit: SpeedUnit;
  /** Gust speed in the same unit as `speed`. Missing on older wind packages. */
  gustSpeed?: number;
};

/** Oceanographic current: direction is where the current goes TOWARD, degrees true. */
export type CurrentVector = {
  directionDegrees: number;
  speed: number;
  unit: SpeedUnit;
};

/** Wave direction is where the waves come FROM, degrees true. */
export type WaveVector = {
  directionDegrees: number;
  heightMeters: number;
  periodSeconds: number;
};

/** Precipitation for one 3-hour step. Missing on older wind and current packages. */
export type PrecipitationSample = {
  mmPer3h: number;
};

export type ForecastSample = {
  wind?: WindVector;
  current?: CurrentVector;
  wave?: WaveVector;
  precipitation?: PrecipitationSample;
  /**
   * Sea level relative to mean sea level, metres. Missing on older current packages.
   * Null when the model has no value at that cell. Zero is a real water level.
   */
  waterLevel?: number | null;
};

export type ForecastPoint = {
  latitude: number;
  longitude: number;
  /** Aligned with NeutralForecast.timeAxis. */
  samples: readonly ForecastSample[];
};

/**
 * Provider-neutral forecast. Screens and the map read this shape only.
 * A grid is indexed samples[time][latitude][longitude].
 */
export type NeutralForecast = {
  regionId: string;
  providerId: string;
  model: string;
  modelRunAt: string;
  fetchedAt: string;
  expiresAt: string;
  license: string;
  licenseUrl: string;
  attribution: string;
  timeAxis: readonly string[];
  geometry:
    | {
        kind: 'points';
        points: readonly ForecastPoint[];
      }
    | {
        kind: 'grid';
        latitudes: readonly number[];
        longitudes: readonly number[];
        samples: readonly (readonly (readonly ForecastSample[])[])[];
      };
};
