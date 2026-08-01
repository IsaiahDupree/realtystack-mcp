// lib/tools.js — MCP tool definitions for the RealtyStack connector.
//
// One tool per RealtyStack API /v1 endpoint (see openapi.yaml in the
// realestate-api repo for the source of truth). Every tool is a thin, stateless
// fetch against the live RealtyStack deployment — no caching, no per-caller auth,
// no per-caller state. RealtyStack's data (U.S. property records, AVM sale-value /
// rent estimates, active sale + rental listings — sourced from RentCast) has no
// per-user dimension, so there is nothing to gate on the MCP-caller side: every
// caller sends the same request shape and gets the same real data back.
//
// The upstream realestate-api deployment IS metered (sold on RapidAPI/Apify, and
// itself layered over RentCast's metered quota), and its /v1/* routes are guarded
// by a RapidAPI proxy secret (see realestate-api/src/guard.js). This connector
// authenticates its own outbound calls by sending that same proxy secret as the
// `X-RapidAPI-Proxy-Secret` header (REALTYSTACK_MCP_PROXY_SECRET) and applies its
// own soft per-IP rate limit (api/mcp.js + lib/ratelimit.js) so this free MCP tier
// stays a discovery/growth channel rather than an unmetered bypass of the paid
// listing.
//
// Base URL is configurable via REALTYSTACK_MCP_API_BASE_URL for local/self-hosted
// testing; it defaults to the production deployment.

import { z } from 'zod';

const BASE_URL = (process.env.REALTYSTACK_MCP_API_BASE_URL || 'https://realestate-api-kappa.vercel.app').replace(/\/+$/, '');
// The production RealtyStack deployment gates /v1/* behind a RapidAPI-proxy-secret
// (see realestate-api/src/guard.js). This connector authenticates by sending that
// same secret as the X-RapidAPI-Proxy-Secret header to reach real data — see
// lib/ratelimit.js for the usage cap that keeps this a free/discovery tier rather
// than an unmetered bypass of the paid RapidAPI/Apify listing. (Verified: sending
// X-RapidAPI-Proxy-Secret passes the guard and reaches real data; sending nothing
// returns 403 "served through RapidAPI".)
const PROXY_SECRET = process.env.REALTYSTACK_MCP_PROXY_SECRET || '';

const asText = (obj) => ({ content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }] });
const asError = (err) => ({
  isError: true,
  content: [{ type: 'text', text: `Error: ${err.message || String(err)}` }],
});

// Every RealtyStack tool only reads real-estate data — never writes, never touches
// a caller's account (there is no account). openWorldHint is true because the
// underlying data comes from live property records / listings (an open, changing
// world outside this server's control).
const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

// Property-type enums differ slightly across endpoints: records/sale listings
// include Land; the AVM/rental surfaces do not.
const PROPERTY_TYPES = ['Single Family', 'Condo', 'Townhouse', 'Manufactured', 'Multi-Family', 'Apartment', 'Land'];
const PROPERTY_TYPES_NO_LAND = ['Single Family', 'Condo', 'Townhouse', 'Manufactured', 'Multi-Family', 'Apartment'];

function buildUrl(path, params = {}) {
  const url = new URL(BASE_URL + path);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    url.searchParams.set(key, String(value));
  }
  return url;
}

async function callUpstream(path, params) {
  const url = buildUrl(path, params);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  let res;
  try {
    const headers = { accept: 'application/json' };
    if (PROXY_SECRET) headers['X-RapidAPI-Proxy-Secret'] = PROXY_SECRET;
    res = await fetch(url, { headers, signal: controller.signal });
  } catch (e) {
    throw new Error(`RealtyStack API request failed (${url.pathname}${url.search}): ${e.message || e}`);
  } finally {
    clearTimeout(timeout);
  }

  const text = await res.text();
  let body;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }

  if (!res.ok) {
    const message = body?.error?.message || `RealtyStack API returned HTTP ${res.status} for ${url.pathname}${url.search}`;
    const err = new Error(message);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

// Wraps a (args) => { path, params } mapper into an MCP tool handler that calls
// RealtyStack and returns the JSON as tool-result content, or a typed error.
function forward(mapper) {
  return async (args = {}) => {
    try {
      const { path, params } = mapper(args);
      return asText(await callUpstream(path, params));
    } catch (err) {
      return asError(err);
    }
  };
}

export function registerTools(server) {
  server.registerTool(
    'search_properties',
    {
      title: 'Search property records',
      description:
        'Search normalized U.S. property records (owner, structural attributes, tax assessments, tax + sale history) by location. Pin a location one of three ways: a full address, a city+state(+zipCode), or a latitude+longitude point with a radius (miles). All other parameters narrow the result set. Records are cached 24h upstream, so meta.cached may be true on repeat queries.',
      inputSchema: {
        address: z.string().optional().describe('Full address, format "Street, City, State, Zip". Alternative to city/state/zipCode or lat+long. e.g. "5500 Grand Lake Dr, San Antonio, TX, 78244".'),
        city: z.string().optional().describe('City name; combine with state (and optionally zipCode) for an area search.'),
        state: z.string().optional().describe('2-character state abbreviation, e.g. TX.'),
        zipCode: z.string().optional().describe('5-digit ZIP code.'),
        latitude: z.number().optional().describe('Latitude of the search center; requires longitude and radius.'),
        longitude: z.number().optional().describe('Longitude of the search center; requires latitude and radius.'),
        radius: z.number().optional().describe('Search radius in miles (max 100); used with latitude/longitude.'),
        propertyType: z.enum(PROPERTY_TYPES).optional().describe('Filter by property type.'),
        bedrooms: z.string().optional().describe('Bedroom count; supports ranges and multiple values.'),
        bathrooms: z.string().optional().describe('Bathroom count; supports fractions, ranges, and multiple values.'),
        squareFootage: z.string().optional().describe('Living-area square footage; supports ranges and multiple values.'),
        lotSize: z.string().optional().describe('Lot size in square feet; supports ranges and multiple values.'),
        yearBuilt: z.string().optional().describe('Year built; supports ranges and multiple values.'),
        saleDateRange: z.string().optional().describe('Days since last sale (min 1) — restricts to properties last sold within that window.'),
        limit: z.number().int().min(1).max(500).optional().describe('Max records to return per page. Default 50.'),
        offset: z.number().int().min(0).optional().describe('Number of records to skip, for pagination. Default 0.'),
        includeTotalCount: z.boolean().optional().describe('When true, RentCast also returns the total matching count. Default false.'),
      },
      annotations: RO,
    },
    forward(({ address, city, state, zipCode, latitude, longitude, radius, propertyType, bedrooms, bathrooms, squareFootage, lotSize, yearBuilt, saleDateRange, limit, offset, includeTotalCount }) => ({
      path: '/v1/properties',
      params: { address, city, state, zipCode, latitude, longitude, radius, propertyType, bedrooms, bathrooms, squareFootage, lotSize, yearBuilt, saleDateRange, limit, offset, includeTotalCount },
    }))
  );

  server.registerTool(
    'get_property',
    {
      title: 'Get one property record by id',
      description:
        'Full detail for a single property record, keyed by its RentCast id (the same id returned on every search_properties, avm_value, avm_rent, and listings record). Returns 404 if no property matches the id. Cached 24h upstream.',
      inputSchema: {
        id: z.string().describe('RentCast property id (from a prior search_properties, avm_value/avm_rent, or listings response), e.g. "5500-Grand-Lake-Dr,-San-Antonio,-TX-78244".'),
      },
      annotations: RO,
    },
    forward(({ id }) => ({
      path: `/v1/properties/${encodeURIComponent(id)}`,
      params: {},
    }))
  );

  server.registerTool(
    'avm_value',
    {
      title: 'AVM sale-value estimate with comparables',
      description:
        "Run RentCast's automated valuation model for a subject property and return a point price estimate, a priceRangeLow/priceRangeHigh band, the resolved subjectProperty, and comparables[] — recent comparable sales each scored with a distance (miles) and correlation (0-1 similarity). Pin the subject with either address or latitude+longitude; when subject attributes are unknown, supply propertyType/bedrooms/bathrooms/squareFootage (or leave lookupSubjectAttributes true to have RentCast fill them). Cached 6h upstream.",
      inputSchema: {
        address: z.string().optional().describe('Subject property address. Required unless latitude+longitude are given. e.g. "5500 Grand Lake Dr, San Antonio, TX, 78244".'),
        latitude: z.number().optional().describe('Subject latitude; alternative to address (requires longitude).'),
        longitude: z.number().optional().describe('Subject longitude; alternative to address (requires latitude).'),
        propertyType: z.enum(PROPERTY_TYPES).optional().describe('Subject property type; improves comparable selection.'),
        bedrooms: z.number().optional().describe('Subject bedroom count; 0 indicates a studio.'),
        bathrooms: z.number().optional().describe('Subject bathroom count; supports fractions.'),
        squareFootage: z.number().optional().describe('Subject living-area square footage.'),
        maxRadius: z.number().optional().describe('Max distance between comparables and subject, in miles.'),
        daysOld: z.number().int().optional().describe('Max days since comparable listings were last seen (min 1).'),
        compCount: z.number().int().min(5).max(25).optional().describe('Number of comparables to use in the estimate. Default 15.'),
        lookupSubjectAttributes: z.boolean().optional().describe('When true, RentCast looks up any missing subject attributes from its records. Default true.'),
      },
      annotations: RO,
    },
    forward(({ address, latitude, longitude, propertyType, bedrooms, bathrooms, squareFootage, maxRadius, daysOld, compCount, lookupSubjectAttributes }) => ({
      path: '/v1/avm/value',
      params: { address, latitude, longitude, propertyType, bedrooms, bathrooms, squareFootage, maxRadius, daysOld, compCount, lookupSubjectAttributes },
    }))
  );

  server.registerTool(
    'avm_rent',
    {
      title: 'AVM long-term-rent estimate with comparables',
      description:
        "Run RentCast's automated model for long-term (12-month lease) rent and return a point rent estimate, a rentRangeLow/rentRangeHigh band, the resolved subjectProperty, and comparables[] — recent comparable rentals each scored with distance and correlation. Same subject-pinning rules as avm_value (address or latitude+longitude, plus optional subject attributes). Cached 6h upstream.",
      inputSchema: {
        address: z.string().optional().describe('Subject property address. Required unless latitude+longitude are given. e.g. "5500 Grand Lake Dr, San Antonio, TX, 78244".'),
        latitude: z.number().optional().describe('Subject latitude; alternative to address (requires longitude).'),
        longitude: z.number().optional().describe('Subject longitude; alternative to address (requires latitude).'),
        propertyType: z.enum(PROPERTY_TYPES_NO_LAND).optional().describe('Subject property type; improves comparable selection.'),
        bedrooms: z.number().optional().describe('Subject bedroom count; 0 indicates a studio.'),
        bathrooms: z.number().optional().describe('Subject bathroom count; supports fractions.'),
        squareFootage: z.number().optional().describe('Subject living-area square footage.'),
        maxRadius: z.number().optional().describe('Max distance between comparables and subject, in miles.'),
        daysOld: z.number().int().optional().describe('Max days since comparable rentals were last seen (min 1).'),
        compCount: z.number().int().min(5).max(25).optional().describe('Number of comparable rentals to use in the estimate. Default 15.'),
        lookupSubjectAttributes: z.boolean().optional().describe('When true, RentCast looks up any missing subject attributes from its records. Default true.'),
      },
      annotations: RO,
    },
    forward(({ address, latitude, longitude, propertyType, bedrooms, bathrooms, squareFootage, maxRadius, daysOld, compCount, lookupSubjectAttributes }) => ({
      path: '/v1/avm/rent',
      params: { address, latitude, longitude, propertyType, bedrooms, bathrooms, squareFootage, maxRadius, daysOld, compCount, lookupSubjectAttributes },
    }))
  );

  server.registerTool(
    'search_sale_listings',
    {
      title: 'Search active (or inactive) sale listings',
      description:
        'Return a page of for-sale listings (list price, status, days on market, MLS name/number, listing agent + office contact, and price/status history) for a location. Same location-pinning rules as search_properties (address, city+state(+zipCode), or latitude+longitude+radius). Each record is tagged listingKind:"sale". Listings move faster than records, so these are cached only 30 minutes upstream.',
      inputSchema: {
        address: z.string().optional().describe('Full address to match a specific listing.'),
        city: z.string().optional().describe('City name; combine with state for an area search.'),
        state: z.string().optional().describe('2-character state abbreviation.'),
        zipCode: z.string().optional().describe('5-digit ZIP code.'),
        latitude: z.number().optional().describe('Latitude of the search center; requires longitude and radius.'),
        longitude: z.number().optional().describe('Longitude of the search center; requires latitude and radius.'),
        radius: z.number().optional().describe('Search radius in miles (max 100); used with latitude/longitude.'),
        propertyType: z.enum(PROPERTY_TYPES).optional().describe('Filter by property type.'),
        bedrooms: z.string().optional().describe('Bedroom count; supports ranges and multiple values.'),
        bathrooms: z.string().optional().describe('Bathroom count; supports fractions, ranges, and multiple values.'),
        squareFootage: z.string().optional().describe('Living-area square footage; supports ranges and multiple values.'),
        lotSize: z.string().optional().describe('Lot size in square feet; supports ranges and multiple values.'),
        yearBuilt: z.string().optional().describe('Year built; supports ranges and multiple values.'),
        status: z.enum(['Active', 'Inactive']).optional().describe('Listing status to return; defaults to Active.'),
        price: z.string().optional().describe('Listed price; supports ranges and multiple values.'),
        daysOld: z.string().optional().describe('Max days since the listing was last seen (min 1).'),
        limit: z.number().int().min(1).max(500).optional().describe('Max listings to return per page. Default 50.'),
        offset: z.number().int().min(0).optional().describe('Number of listings to skip, for pagination. Default 0.'),
        includeTotalCount: z.boolean().optional().describe('When true, RentCast also returns the total matching count. Default false.'),
      },
      annotations: RO,
    },
    forward(({ address, city, state, zipCode, latitude, longitude, radius, propertyType, bedrooms, bathrooms, squareFootage, lotSize, yearBuilt, status, price, daysOld, limit, offset, includeTotalCount }) => ({
      path: '/v1/listings/sale',
      params: { address, city, state, zipCode, latitude, longitude, radius, propertyType, bedrooms, bathrooms, squareFootage, lotSize, yearBuilt, status, price, daysOld, limit, offset, includeTotalCount },
    }))
  );

  server.registerTool(
    'search_rental_listings',
    {
      title: 'Search active (or inactive) long-term rental listings',
      description:
        'Return a page of long-term (12-month lease) rental listings — same record shape as search_sale_listings (monthly price is the asking rent), but each record is tagged listingKind:"rental-long-term". Same location-pinning rules and 30-minute upstream cache as the sale-listings endpoint.',
      inputSchema: {
        address: z.string().optional().describe('Full address to match a specific listing.'),
        city: z.string().optional().describe('City name; combine with state for an area search.'),
        state: z.string().optional().describe('2-character state abbreviation.'),
        zipCode: z.string().optional().describe('5-digit ZIP code.'),
        latitude: z.number().optional().describe('Latitude of the search center; requires longitude and radius.'),
        longitude: z.number().optional().describe('Longitude of the search center; requires latitude and radius.'),
        radius: z.number().optional().describe('Search radius in miles (max 100); used with latitude/longitude.'),
        propertyType: z.enum(PROPERTY_TYPES_NO_LAND).optional().describe('Filter by property type.'),
        bedrooms: z.string().optional().describe('Bedroom count; supports ranges and multiple values.'),
        bathrooms: z.string().optional().describe('Bathroom count; supports fractions, ranges, and multiple values.'),
        squareFootage: z.string().optional().describe('Living-area square footage; supports ranges and multiple values.'),
        lotSize: z.string().optional().describe('Lot size in square feet; supports ranges and multiple values.'),
        yearBuilt: z.string().optional().describe('Year built; supports ranges and multiple values.'),
        status: z.enum(['Active', 'Inactive']).optional().describe('Listing status to return; defaults to Active.'),
        price: z.string().optional().describe('Listed rent; supports ranges and multiple values.'),
        daysOld: z.string().optional().describe('Max days since the listing was last seen (min 1).'),
        limit: z.number().int().min(1).max(500).optional().describe('Max listings to return per page. Default 50.'),
        offset: z.number().int().min(0).optional().describe('Number of listings to skip, for pagination. Default 0.'),
        includeTotalCount: z.boolean().optional().describe('When true, RentCast also returns the total matching count. Default false.'),
      },
      annotations: RO,
    },
    forward(({ address, city, state, zipCode, latitude, longitude, radius, propertyType, bedrooms, bathrooms, squareFootage, lotSize, yearBuilt, status, price, daysOld, limit, offset, includeTotalCount }) => ({
      path: '/v1/listings/rental',
      params: { address, city, state, zipCode, latitude, longitude, radius, propertyType, bedrooms, bathrooms, squareFootage, lotSize, yearBuilt, status, price, daysOld, limit, offset, includeTotalCount },
    }))
  );
}

export const BASE_URL_FOR_HEALTH = BASE_URL;
