/**
 * Copied from jsnielsendk/sejl-sikkert-app@58056c45ebf0fd0af913325528f8a61fc6656402
 * Source: src/weather/validate.ts
 * Gust validation follows jsnielsendk/sejl-sikkert-app@636e5f2efd630e252cb0b08319fa310ba8bee647
 * (PR #161, pending merge).
 * Water-level validation accepts null and finite metres in [-5, 5].
 */

import type { ForecastSample, NeutralForecast } from './types';

function assertSample(sample: ForecastSample): void {
  if (sample.wind && sample.wind.unit !== 'm/s' && sample.wind.unit !== 'kn') {
    throw new Error('Wind vector is missing a speed unit.');
  }
  if (sample.wind && sample.wind.gustSpeed !== undefined) {
    const gust = sample.wind.gustSpeed;
    if (typeof gust !== 'number' || !Number.isFinite(gust) || gust < 0) {
      throw new Error('Gust speed must be a finite number.');
    }
  }
  if (sample.current && sample.current.unit !== 'm/s' && sample.current.unit !== 'kn') {
    throw new Error('Current vector is missing a speed unit.');
  }
  if (sample.precipitation) {
    const mm = sample.precipitation.mmPer3h;
    if (typeof mm !== 'number' || !Number.isFinite(mm) || mm < 0) {
      throw new Error('Precipitation must be a finite millimetre amount.');
    }
  }
  if (sample.waterLevel !== undefined && sample.waterLevel !== null) {
    const level = sample.waterLevel;
    if (typeof level !== 'number' || !Number.isFinite(level) || level < -5 || level > 5) {
      throw new Error('Water level must be a finite metre amount.');
    }
  }
}

export function assertNeutralForecast(forecast: NeutralForecast): void {
  if (forecast.providerId.trim() === '' || forecast.timeAxis.length === 0) {
    throw new Error('A forecast needs a provider id and a time axis.');
  }
  if (forecast.geometry.kind === 'points') {
    for (const point of forecast.geometry.points) {
      if (point.samples.length !== forecast.timeAxis.length) {
        throw new Error('Point samples must follow the time axis.');
      }
      point.samples.forEach(assertSample);
    }
    return;
  }
  const { latitudes, longitudes, samples } = forecast.geometry;
  if (samples.length !== forecast.timeAxis.length) {
    throw new Error('Grid time steps must follow the time axis.');
  }
  for (const timeStep of samples) {
    if (timeStep.length !== latitudes.length) {
      throw new Error('Grid latitude rows do not match the latitude axis.');
    }
    for (const row of timeStep) {
      if (row.length !== longitudes.length) {
        throw new Error('Grid longitude columns do not match the longitude axis.');
      }
      row.forEach(assertSample);
    }
  }
}
