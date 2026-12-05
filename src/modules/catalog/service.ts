import { prisma } from '../../lib/prisma.js';
import { env } from '../../config/env.js';
import { publicFileUrl, resolveCoverImageUrl } from '../files/public-url.js';
import { ratesService } from '../rates/service.js';
import { settingsService } from '../settings/service.js';
import {
  effectiveRooms,
  parseStayWindow,
  priceStay,
  Rational,
  splitGuests,
  calculateMoneyFromBase,
  RateInput,
  SeasonInput,
  FxRates,
  rateCoversGuests,
  occupancyFitRank,
  guestNetRate,
} from '../pricing/index.js';
import { roomMaxOccupancyMap, toRateInput } from '../pricing/rate-input.js';
import {
  canonicalMealPlan,
  hotelMatchesMealPlans,
  hotelMatchesStayType,
  mealPlanSelected,
  parseMealPlanFilters,
} from './stay-filters.js';
import { getCaracasWallDate } from '../../lib/caracas-time.js';
import {
  InvalidStayWindowError,
  NotFoundError,
} from '../../lib/errors.js';
import {
  hotelAcceptsPets,
  hotelMatchesRequiredAmenities,
  isPetsAllowedFilter,
  parseAmenityFilterTags,
  parseHotelAmenities,
} from '../../shared/hotelAmenities.js';

export const TOP_HOTELS_BY_PRICE_LIMIT = 5;
export const TOP_HOTELS_DEFAULT_NIGHTS = 1;

function addDaysToIsoDate(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface CatalogSearchParams {
  destination?: string;
  check_in?: string;
  check_out?: string;
  adults?: number;
  children?: number;
  rooms?: number;
  meal_plan?: string;
  max_price?: number;
  category?: string;
  currency?: 'USD' | 'EUR';
  meal_plans?: string | string[];
  q?: string;
  amenities?: string;
  pets_allowed?: string | boolean;
  sort?: 'price_asc' | 'price_desc' | 'stars_desc';
  cursor?: string;
  limit?: number;
}

function pricedNetRate(
  netRate: { toString(): string },
  markupPercent: { toString(): string } | null | undefined,
  hotelCommission: { toString(): string } | null | undefined
): string {
  return guestNetRate(
    netRate.toString(),
    markupPercent == null ? null : markupPercent.toString(),
    hotelCommission == null ? null : hotelCommission.toString()
  );
}

function mapDbRatesToSeasonInput(
  rates: {
    id: string;
    roomTypeId: string;
    seasonId: string;
    mealPlan: string;
    concept: string | null;
    priceKind: string;
    pricingUnit: string;
    netRate: { toString(): string };
    markupPercent: { toString(): string } | null;
    minNights: number;
    isActive: boolean;
  }[],
  rooms: { id: string; maxOccupancy: number }[],
  defaultCommission: { toString(): string }
): RateInput[] {
  const occ = roomMaxOccupancyMap(rooms);
  return rates.map((r) => ({
    ...toRateInput(r, occ.get(r.roomTypeId) ?? 2),
    netRate: pricedNetRate(r.netRate, r.markupPercent, defaultCommission),
  }));
}

function isBetterGuestRate(
  candidate: RateInput,
  current: RateInput,
  guests: number,
  candidateAmount: Rational,
  currentAmount: Rational
): boolean {
  const rankDiff = occupancyFitRank(candidate, guests) - occupancyFitRank(current, guests);
  if (rankDiff !== 0) return rankDiff > 0;
  return candidateAmount.cmp(currentAmount) < 0;
}

export function calculateUndatedDesde(
  hotelRooms: { id: string; maxOccupancy: number }[],
  pureSeasons: SeasonInput[],
  mealPlans: string[],
  filterMealPlan: string | string[] | undefined,
  roomsQuoted: number,
  totalGuests: number,
  baseCurrency: any,
  isSoloDivisas: boolean,
  fx: any
): { price: any; availability: 'ok' | 'no_rate' } {
  const split = splitGuests(totalGuests, roomsQuoted);
  const biggestInRoom = Math.max(...split, 1);
  // Rates store codes (BB, MAP, AI) while filters send ids (breakfast…): compare canonical ids.
  const selectedPlans = parseMealPlanFilters(undefined, filterMealPlan);
  let bestUsdt = Infinity;
  let bestBase = Infinity;
  let bestMoney: any = null;

  for (const room of hotelRooms) {
    if (room.maxOccupancy < biggestInRoom) continue;

    for (const mp of mealPlans) {
      if (!mealPlanSelected(mp, selectedPlans)) continue;

      let roomTotalRat = new Rational(0n, 1n);
      let canPriceAll = true;

      for (const guestsInRoom of split) {
        let bestRateForGuest: RateInput | null = null;
        let bestRateForGuestRat: Rational | null = null;

        for (const s of pureSeasons) {
          if (!s.isActive) continue;
          for (const r of s.rates) {
            if (!r.isActive || r.roomTypeId !== room.id || r.mealPlan !== mp || r.priceKind !== 'IMPORTE') continue;
            if (r.concept !== 'OCUPACION' && r.concept !== null) continue;
            if (!rateCoversGuests(r, guestsInRoom)) continue;
            if (r.minNights > 1) continue;

            const rateRat = Rational.from(r.netRate);
            const mult = r.pricingUnit === 'per_room' ? 1n : BigInt(guestsInRoom);
            const rateBaseRat = rateRat.mul(mult);

            if (
              bestRateForGuest === null ||
              bestRateForGuestRat === null ||
              isBetterGuestRate(r, bestRateForGuest, guestsInRoom, rateBaseRat, bestRateForGuestRat)
            ) {
              bestRateForGuest = r;
              bestRateForGuestRat = rateBaseRat;
            }
          }
        }

        if (!bestRateForGuestRat) {
          canPriceAll = false;
          break;
        }
        roomTotalRat = roomTotalRat.add(bestRateForGuestRat);
      }

      if (canPriceAll) {
        const money = calculateMoneyFromBase(roomTotalRat, baseCurrency, isSoloDivisas, fx);
        if (money.usdt < bestUsdt || (money.usdt === bestUsdt && money.base < bestBase)) {
          bestUsdt = money.usdt;
          bestBase = money.base;
          bestMoney = money;
        }
      }
    }
  }

  if (bestMoney) {
    return { price: bestMoney, availability: 'ok' };
  }
  return { price: null, availability: 'no_rate' };
}

export class CatalogService {
  async getDestinations() {
    const fx = await ratesService.getLatestEffectiveRates();
    const hotels = await prisma.hotel.findMany({
      where: { isActive: true },
      include: {
        rooms: { where: { isActive: true } },
        seasons: {
          where: { isActive: true },
          include: { rates: { where: { isActive: true } } },
        },
        images: { where: { status: 'published' }, orderBy: { sortOrder: 'asc' }, take: 1 },
      },
    });

    const destMap = new Map<
      string,
      {
        slug: string;
        name: string;
        hotel_count: number;
        starting_price: number | null;
        starting_currency: 'USD' | 'EUR' | null;
        image: string | null;
        bestUsdt: number;
      }
    >();

    for (const h of hotels) {
      const slug = h.destination.toLowerCase().replace(/\s+/g, '-');
      const firstImage = h.images[0];
      const image =
        resolveCoverImageUrl(h.coverImageKey, h.coverImageUrl) ||
        (firstImage ? publicFileUrl(firstImage.key) : null);

      const mealPlans = Array.from(new Set(h.seasons.flatMap((s) => s.rates.map((r) => r.mealPlan))));
      const pureSeasons: SeasonInput[] = h.seasons.map((s) => ({
        id: s.id,
        hotelId: s.hotelId,
        name: s.name,
        priority: s.priority,
        dateFrom: s.dateFrom.toISOString().slice(0, 10),
        dateTo: s.dateTo.toISOString().slice(0, 10),
        bookingFrom: s.bookingFrom ? s.bookingFrom.toISOString().slice(0, 10) : null,
        bookingTo: s.bookingTo ? s.bookingTo.toISOString().slice(0, 10) : null,
        isActive: s.isActive,
        rates: mapDbRatesToSeasonInput(s.rates, h.rooms, h.defaultCommissionPercent),
      }));

      const undated =
        h.rooms.length > 0 && mealPlans.length > 0
          ? calculateUndatedDesde(
              h.rooms,
              pureSeasons,
              mealPlans,
              undefined,
              1,
              2,
              h.baseCurrency as any,
              h.isSoloDivisas,
              fx
            )
          : { price: null, availability: 'no_rate' as const };

      let dest = destMap.get(slug);
      if (!dest) {
        dest = {
          slug,
          name: h.destination,
          hotel_count: 0,
          starting_price: null,
          starting_currency: null,
          image,
          bestUsdt: Infinity,
        };
        destMap.set(slug, dest);
      }
      dest.hotel_count++;
      if (!dest.image && image) dest.image = image;

      const price = undated.price;
      if (
        price &&
        (price.usdt < dest.bestUsdt ||
          (price.usdt === dest.bestUsdt &&
            (dest.starting_price == null || price.base < dest.starting_price)))
      ) {
        dest.bestUsdt = price.usdt;
        dest.starting_price = price.base;
        dest.starting_currency = h.baseCurrency === 'EUR' ? 'EUR' : 'USD';
        if (image) dest.image = image;
      }
    }

    return {
      destinations: Array.from(destMap.values()).map(({ bestUsdt: _bestUsdt, ...dest }) => dest),
    };
  }

  async getTopHotelsByPrice(params: { destination: string; check_in: string }) {
    const check_out = addDaysToIsoDate(params.check_in, TOP_HOTELS_DEFAULT_NIGHTS);
    return this.searchHotels({
      destination: params.destination,
      check_in: params.check_in,
      check_out,
      sort: 'price_asc',
      limit: TOP_HOTELS_BY_PRICE_LIMIT,
    });
  }

  async searchHotels(params: CatalogSearchParams) {
    const adults = Math.min(20, Math.max(1, Number(params.adults) || 2));
    const children = Math.min(20, Math.max(0, Number(params.children) || 0));
    const rooms = Math.min(10, Math.max(1, Number(params.rooms) || 1));
    const limit = Math.min(50, Math.max(1, Number(params.limit) || 20));
    const totalGuests = adults + children;

    const hasDates = Boolean(params.check_in && params.check_out);
    let stayWindow = null;
    if (hasDates) {
      stayWindow = parseStayWindow(params.check_in!, params.check_out!);
    }

    const fx = await ratesService.getLatestEffectiveRates();
    const bookingDate = env.PRICING_NOW || getCaracasWallDate();

    const whereClause: any = { isActive: true };
    if (params.destination) {
      whereClause.destination = {
        contains: params.destination.replace(/-/g, ' '),
      };
    }
    if (params.currency === 'USD' || params.currency === 'EUR') {
      whereClause.baseCurrency = params.currency;
    }
    if (params.q) {
      whereClause.name = { contains: params.q };
    }

    const hotels = await prisma.hotel.findMany({
      where: whereClause,
      include: {
        rooms: { where: { isActive: true } },
        seasons: {
          where: { isActive: true },
          include: { rates: { where: { isActive: true } } },
        },
        paymentRules: true,
        images: { where: { status: 'published' }, orderBy: { sortOrder: 'asc' } },
      },
    });

    const requiredAmenityTags = parseAmenityFilterTags(params.amenities);
    const petsRequired = isPetsAllowedFilter(params.pets_allowed);

    const items: any[] = [];
    const mealPlanCounts: Record<string, number> = {};

    for (const h of hotels) {
      if (h.rooms.length === 0) continue;

      if (petsRequired && !hotelAcceptsPets(h)) {
        continue;
      }
      if (
        !hotelMatchesRequiredAmenities(h.amenities, requiredAmenityTags)
      ) {
        continue;
      }

      const hotelAmenities = parseHotelAmenities(h.amenities);
      const petsAllowed = hotelAcceptsPets(h);

      const maxOcc = Math.max(...h.rooms.map((r) => r.maxOccupancy), 1);
      const roomsQuoted = effectiveRooms(rooms, totalGuests, maxOcc);

      if (!hotelMatchesStayType(h.category, params.category)) {
        continue;
      }

      const mealPlansSet = new Set<string>();
      h.seasons.forEach((s) => s.rates.forEach((r) => mealPlansSet.add(r.mealPlan)));
      const mealPlans = Array.from(mealPlansSet);
      const selectedMealPlans = parseMealPlanFilters(params.meal_plan, params.meal_plans);

      // Facet counts ignore the meal-plan filter itself, so the filter can list every plan on offer.
      const countPlans = (plans: Iterable<string>) => {
        for (const plan of new Set(Array.from(plans, canonicalMealPlan))) {
          if (plan) mealPlanCounts[plan] = (mealPlanCounts[plan] ?? 0) + 1;
        }
      };

      const firstImage = h.images[0];
      const fallbackImageUrl = firstImage ? publicFileUrl(firstImage.key) : null;
      const imageUrl = resolveCoverImageUrl(h.coverImageKey, h.coverImageUrl) || fallbackImageUrl;

      const pureSeasons: SeasonInput[] = h.seasons.map((s) => ({
        id: s.id,
        hotelId: s.hotelId,
        name: s.name,
        priority: s.priority,
        dateFrom: s.dateFrom.toISOString().slice(0, 10),
        dateTo: s.dateTo.toISOString().slice(0, 10),
        bookingFrom: s.bookingFrom ? s.bookingFrom.toISOString().slice(0, 10) : null,
        bookingTo: s.bookingTo ? s.bookingTo.toISOString().slice(0, 10) : null,
        isActive: s.isActive,
        rates: mapDbRatesToSeasonInput(s.rates, h.rooms, h.defaultCommissionPercent),
      }));

      const purePaymentRules = h.paymentRules.map((pr) => ({
        method: pr.method as any,
        ivaRate: Number(pr.ivaRate),
        surchargePercent: pr.surchargePercent ? Number(pr.surchargePercent) : null,
      }));

      if (hasDates && stayWindow) {
        const split = splitGuests(totalGuests, roomsQuoted);
        let bestOptionPrice: any = null;
        let bestUsdt = Infinity;
        let bestAvailability: any = 'no_rate';
        let minNightsReq: number | undefined;
        const planBestUsdt = new Map<string, number>();

        for (const room of h.rooms) {
          const biggestRoomGuests = Math.max(...split);
          if (room.maxOccupancy < biggestRoomGuests) continue;

          for (const mp of mealPlans) {

            const roomSelections = split.map((guestsInRoom) => ({
              roomTypeId: room.id,
              adults: guestsInRoom,
              children: 0,
              childAges: [],
            }));

            const priced = priceStay({
              checkIn: stayWindow.checkIn,
              checkOut: stayWindow.checkOut,
              mealPlan: mp,
              roomSelections,
              baseCurrency: h.baseCurrency as any,
              isSoloDivisas: h.isSoloDivisas,
              seasons: pureSeasons,
              paymentRules: purePaymentRules,
              fx: fx as any,
              bookingDate,
            });

            if (priced.priced) {
              const plan = canonicalMealPlan(mp);
              planBestUsdt.set(plan, Math.min(planBestUsdt.get(plan) ?? Infinity, priced.total.usdt));
            }
            if (!mealPlanSelected(mp, selectedMealPlans)) continue;

            if (priced.priced) {
              bestAvailability = 'ok';
              if (priced.total.usdt < bestUsdt) {
                bestUsdt = priced.total.usdt;
                bestOptionPrice = priced.total;
              }
            } else {
              if (bestAvailability !== 'ok') {
                bestAvailability = priced.reason;
                if (priced.minNightsRequired !== undefined) {
                  minNightsReq = priced.minNightsRequired;
                }
              }
            }
          }
        }

        countPlans(
          Array.from(planBestUsdt)
            .filter(([, usdt]) => !params.max_price || usdt <= params.max_price)
            .map(([plan]) => plan)
        );

        if (bestAvailability !== 'ok') {
          continue;
        }

        if (params.max_price && bestOptionPrice && bestOptionPrice.usdt > params.max_price) {
          continue;
        }

        items.push({
          slug: h.slug,
          name: h.name,
          destination: h.destination,
          category: h.category,
          star_rating: h.starRating,
          starRating: h.starRating,
          base_currency: h.baseCurrency,
          baseCurrency: h.baseCurrency,
          is_solo_divisas: h.isSoloDivisas,
          isSoloDivisas: h.isSoloDivisas,
          image_url: imageUrl,
          cover_image_url: imageUrl,
          coverImageUrl: imageUrl,
          cover_image_key: h.coverImageKey,
          coverImageKey: h.coverImageKey,
          meal_plans: mealPlans,
          rooms_quoted: roomsQuoted,
          price: bestAvailability === 'ok' ? bestOptionPrice : null,
          price_basis: 'stay_total',
          availability: bestAvailability,
          min_nights_required: bestAvailability === 'min_nights' ? minNightsReq : undefined,
          amenities: hotelAmenities,
          pets_allowed: petsAllowed,
          petsAllowed,
        });
      } else {
        const undatedRes = calculateUndatedDesde(
          h.rooms,
          pureSeasons,
          mealPlans,
          selectedMealPlans,
          roomsQuoted,
          totalGuests,
          h.baseCurrency as any,
          h.isSoloDivisas,
          fx
        );

        countPlans(mealPlans);
        if (!hotelMatchesMealPlans(mealPlans, selectedMealPlans)) {
          continue;
        }

        if (params.max_price && undatedRes.price && undatedRes.price.usdt > params.max_price) {
          continue;
        }

        items.push({
          slug: h.slug,
          name: h.name,
          destination: h.destination,
          category: h.category,
          star_rating: h.starRating,
          starRating: h.starRating,
          base_currency: h.baseCurrency,
          baseCurrency: h.baseCurrency,
          is_solo_divisas: h.isSoloDivisas,
          isSoloDivisas: h.isSoloDivisas,
          image_url: imageUrl,
          cover_image_url: imageUrl,
          coverImageUrl: imageUrl,
          cover_image_key: h.coverImageKey,
          coverImageKey: h.coverImageKey,
          meal_plans: mealPlans,
          rooms_quoted: roomsQuoted,
          price: undatedRes.price,
          price_basis: 'per_night_from',
          availability: undatedRes.availability,
          amenities: hotelAmenities,
          pets_allowed: petsAllowed,
          petsAllowed,
        });
      }
    }

    const sort = params.sort || 'price_asc';
    items.sort((a, b) => {
      const aAvail = a.availability === 'ok' ? 1 : 0;
      const bAvail = b.availability === 'ok' ? 1 : 0;
      if (bAvail !== aAvail) return bAvail - aAvail;

      if (sort === 'stars_desc') {
        const starDiff = (b.star_rating ?? 0) - (a.star_rating ?? 0);
        if (starDiff !== 0) return starDiff;
      }

      const aUsdt = a.price ? a.price.usdt : (sort === 'price_desc' ? -Infinity : Infinity);
      const bUsdt = b.price ? b.price.usdt : (sort === 'price_desc' ? -Infinity : Infinity);
      if (aUsdt !== bUsdt) {
        return sort === 'price_desc' ? bUsdt - aUsdt : aUsdt - bUsdt;
      }

      const aBase = a.price ? a.price.base : (sort === 'price_desc' ? -Infinity : Infinity);
      const bBase = b.price ? b.price.base : (sort === 'price_desc' ? -Infinity : Infinity);
      return sort === 'price_desc' ? bBase - aBase : aBase - bBase;
    });

    let startIndex = 0;
    if (params.cursor) {
      try {
        const decoded = Buffer.from(params.cursor, 'base64').toString('utf8');
        startIndex = Number(decoded) || 0;
      } catch {
        startIndex = 0;
      }
    }

    const paginatedItems = items.slice(startIndex, startIndex + limit);
    const nextCursor =
      startIndex + limit < items.length
        ? Buffer.from(String(startIndex + limit)).toString('base64')
        : null;

    return {
      data: {
        items: paginatedItems,
        exchange: fx,
        meal_plan_counts: mealPlanCounts,
      },
      meta: {
        next_cursor: nextCursor,
        applied: {
          check_in: stayWindow ? stayWindow.checkIn : null,
          check_out: stayWindow ? stayWindow.checkOut : null,
          nights: stayWindow ? stayWindow.nights : null,
          adults,
          children,
          rooms,
        },
      },
    };
  }

  async getHotelDetail(slug: string, params: {
    check_in?: string;
    check_out?: string;
    adults?: number;
    children?: number;
    rooms?: number;
  }) {
    const hotel = await prisma.hotel.findUnique({
      where: { slug },
      include: {
        rooms: {
          where: { isActive: true },
          include: { images: { orderBy: { sortOrder: 'asc' } } },
        },
        seasons: {
          where: { isActive: true },
          include: { rates: { where: { isActive: true } } },
        },
        paymentRules: true,
        images: { where: { status: 'published' }, orderBy: { sortOrder: 'asc' } },
        checks: { orderBy: { checkOut: 'desc' }, take: 1 },
      },
    });

    if (!hotel || !hotel.isActive) {
      throw new NotFoundError(`Hotel with slug '${slug}' not found`);
    }

    const adults = Math.min(20, Math.max(1, Number(params.adults) || 2));
    const children = Math.min(20, Math.max(0, Number(params.children) || 0));
    const rooms = Math.min(10, Math.max(1, Number(params.rooms) || 1));
    const totalGuests = adults + children;

    const maxOcc = Math.max(...hotel.rooms.map((r) => r.maxOccupancy), 1);
    const roomsEffective = effectiveRooms(rooms, totalGuests, maxOcc);

    const isGroup = rooms >= env.GROUP_MIN_ROOMS || totalGuests >= env.GROUP_MIN_GUESTS;
    const groupRequest = isGroup
      ? {
          whatsapp_url: `https://wa.me/${env.VUELITOS_WHATSAPP_NUMBER}?text=${encodeURIComponent(`Hola, solicito cotizacion grupal para ${hotel.name}: ${rooms} habitaciones, ${totalGuests} personas`)}`,
          email: 'reservas@vuelitos.com',
        }
      : null;

    const fx = await ratesService.getLatestEffectiveRates();
    const bookingDate = env.PRICING_NOW || getCaracasWallDate();

    const pureSeasons: SeasonInput[] = hotel.seasons.map((s) => ({
      id: s.id,
      hotelId: s.hotelId,
      name: s.name,
      priority: s.priority,
      dateFrom: s.dateFrom.toISOString().slice(0, 10),
      dateTo: s.dateTo.toISOString().slice(0, 10),
      bookingFrom: s.bookingFrom ? s.bookingFrom.toISOString().slice(0, 10) : null,
      bookingTo: s.bookingTo ? s.bookingTo.toISOString().slice(0, 10) : null,
      isActive: s.isActive,
      rates: mapDbRatesToSeasonInput(s.rates, hotel.rooms, hotel.defaultCommissionPercent),
    }));

    const purePaymentRules = hotel.paymentRules.map((pr) => ({
      method: pr.method as any,
      ivaRate: Number(pr.ivaRate),
      surchargePercent: pr.surchargePercent ? Number(pr.surchargePercent) : null,
    }));

    const roomOcc = roomMaxOccupancyMap(hotel.rooms);

    const mealPlansSet = new Set<string>();
    hotel.seasons.forEach((s) => s.rates.forEach((r) => mealPlansSet.add(r.mealPlan)));
    const mealPlans = Array.from(mealPlansSet);

    const stayNights =
      params.check_in && params.check_out
        ? parseStayWindow(params.check_in, params.check_out)
        : null;

    const seasonsForDisplay = stayNights
      ? hotel.seasons.filter((s) => {
          const from = s.dateFrom.toISOString().slice(0, 10);
          const to = s.dateTo.toISOString().slice(0, 10);
          const firstNight = stayNights.dateStrings[0];
          const lastNight = stayNights.dateStrings[stayNights.dateStrings.length - 1];
          return from <= lastNight && firstNight <= to;
        })
      : hotel.seasons;

    const seasonalRates = seasonsForDisplay.map((s) => ({
      season: s.name,
      date_from: s.dateFrom.toISOString().slice(0, 10),
      date_to: s.dateTo.toISOString().slice(0, 10),
      rows: s.rates
        .filter((r) => r.priceKind === 'IMPORTE')
        .map((r) => {
          const money = calculateMoneyFromBase(
            Rational.from(pricedNetRate(r.netRate, r.markupPercent, hotel.defaultCommissionPercent)),
            hotel.baseCurrency as any,
            hotel.isSoloDivisas,
            fx as any
          );
          return {
            room_type_id: r.roomTypeId,
            meal_plan: r.mealPlan,
            occupancy: roomOcc.get(r.roomTypeId) ?? 1,
            per: (r.pricingUnit === 'per_room' ? 'room' : 'person') as 'room' | 'person',
            price: money,
            min_nights: r.minNights,
          };
        }),
    }));

    const undatedRes = calculateUndatedDesde(
      hotel.rooms,
      pureSeasons,
      mealPlans,
      undefined,
      roomsEffective,
      totalGuests,
      hotel.baseCurrency as any,
      hotel.isSoloDivisas,
      fx
    );
    const lowestFromPrice = undatedRes.price;

    let stayData: any = null;
    const hasDates = Boolean(params.check_in && params.check_out);
    if (hasDates && !isGroup) {
      const window = parseStayWindow(params.check_in!, params.check_out!);
      if (!window) {
        throw new InvalidStayWindowError();
      }

      const split = splitGuests(totalGuests, roomsEffective);
      const stayOptions: any[] = [];
      let lowestOptionId: string | null = null;
      let lowestUsdt = Infinity;

      for (const room of hotel.rooms) {
        const fitsParty = room.maxOccupancy >= Math.max(...split);

        for (const mp of mealPlans) {
          const optionId = `${room.id}_${mp}`;

          if (!fitsParty) {
            continue;
          }

          const roomSelections = split.map((guestsInRoom) => ({
            roomTypeId: room.id,
            adults: guestsInRoom,
            children: 0,
            childAges: [],
          }));

          const priced = priceStay({
            checkIn: window.checkIn,
            checkOut: window.checkOut,
            mealPlan: mp,
            roomSelections,
            baseCurrency: hotel.baseCurrency as any,
            isSoloDivisas: hotel.isSoloDivisas,
            seasons: pureSeasons,
            paymentRules: purePaymentRules,
            fx: fx as any,
            bookingDate,
          });

          if (priced.priced) {
            stayOptions.push({
              id: optionId,
              room_type_id: room.id,
              room_name: room.name,
              meal_plan: mp,
              fits_party: true,
              priced: true,
              total: priced.total,
              methods: priced.methods,
            });

            if (priced.total.usdt < lowestUsdt) {
              lowestUsdt = priced.total.usdt;
              lowestOptionId = optionId;
            }
          } else if (priced.reason === 'min_nights') {
            stayOptions.push({
              id: optionId,
              room_type_id: room.id,
              room_name: room.name,
              meal_plan: mp,
              fits_party: true,
              priced: false,
              reason: priced.reason,
              min_nights_required: priced.minNightsRequired,
            });
          }
        }
      }

      stayData = {
        nights: window.nights,
        rooms_effective: roomsEffective,
        options: stayOptions,
        lowest_option_id: lowestOptionId,
      };
    }

    const latestCheck = hotel.checks[0];
    let publicStatus: 'on_request' | 'available' | 'unavailable' = 'on_request';
    if (latestCheck && (latestCheck.status === 'available' || latestCheck.status === 'unavailable')) {
      publicStatus = latestCheck.status;
    }
    const availability = {
      mode: hotel.availabilityMode as 'manual' | 'api',
      status: publicStatus,
      last_checked_at:
        publicStatus !== 'on_request' && latestCheck?.checkedAt
          ? latestCheck.checkedAt.toISOString()
          : null,
    };

    const firstImage = hotel.images[0];
    const fallbackCoverUrl = firstImage ? publicFileUrl(firstImage.key) : null;
    const coverUrl = resolveCoverImageUrl(hotel.coverImageKey, hotel.coverImageUrl) || fallbackCoverUrl;

    const effectiveSettings = await settingsService.getEffectiveCheckoutSettings(hotel.id);
    const cardAvailable = await settingsService.isStripeCardAvailable(hotel.id);
    const checkoutOptions = {
      pay_now: effectiveSettings.payNowEnabled,
      pay_at_hotel: effectiveSettings.payAtHotelEnabled,
      card: cardAvailable,
      payment_window_hours: effectiveSettings.paymentWindowHours,
    };

    if (stayData?.options && !cardAvailable) {
      for (const opt of stayData.options) {
        if (opt.methods) {
          opt.methods = opt.methods.filter((m: any) => m.method !== 'stripe_card');
        }
      }
    }

    const acceptsPets = hotelAcceptsPets(hotel);

    return {
      hotel: {
        slug: hotel.slug,
        name: hotel.name,
        destination: hotel.destination,
        category: hotel.category,
        star_rating: hotel.starRating,
        starRating: hotel.starRating,
        base_currency: hotel.baseCurrency,
        baseCurrency: hotel.baseCurrency,
        is_solo_divisas: hotel.isSoloDivisas,
        isSoloDivisas: hotel.isSoloDivisas,
        description: hotel.description,
        cover_image_url: coverUrl,
        coverImageUrl: coverUrl,
        cover_image_key: hotel.coverImageKey || (firstImage ? firstImage.key : null),
        coverImageKey: hotel.coverImageKey || (firstImage ? firstImage.key : null),
        images: hotel.images.map((img) => ({
          id: img.id,
          key: img.key,
          url: publicFileUrl(img.key),
          alt: img.alt,
          sort_order: img.sortOrder,
          sortOrder: img.sortOrder,
        })),
        meal_plans: mealPlans,
        amenities: parseHotelAmenities(hotel.amenities),
        pets_allowed: acceptsPets,
        petsAllowed: acceptsPets,
      },
      rooms: (stayData
        ? hotel.rooms.filter((r) =>
            stayData.options.some((opt: { room_type_id: string }) => opt.room_type_id === r.id)
          )
        : hotel.rooms
      ).map((r) => {
        const images = (r.images ?? []).map((img) => ({
          id: img.id,
          url: publicFileUrl(img.key),
          alt: img.alt,
          sort_order: img.sortOrder,
        }));
        return {
          id: r.id,
          name: r.name,
          max_occupancy: r.maxOccupancy,
          image: images[0]?.url ?? null,
          image_url: images[0]?.url ?? null,
          alt: images[0]?.alt ?? r.name,
          images,
        };
      }),
      seasonal_rates: seasonalRates,
      from_price: lowestFromPrice ? { price: lowestFromPrice, per: 'night' as const } : null,
      stay: stayData,
      availability,
      group_request: groupRequest,
      checkout_options: checkoutOptions,
      exchange: fx,
    };
  }

  async priceCheckout(slug: string, body: {
    check_in: string;
    check_out: string;
    meal_plan: string;
    room_selections: {
      room_type_id: string;
      adults: number;
      children: number;
      child_ages: number[];
    }[];
  }) {
    const hotel = await prisma.hotel.findUnique({
      where: { slug },
      include: {
        rooms: { where: { isActive: true } },
        seasons: {
          where: { isActive: true },
          include: { rates: { where: { isActive: true } } },
        },
        paymentRules: true,
      },
    });

    if (!hotel || !hotel.isActive) {
      throw new NotFoundError(`Hotel with slug '${slug}' not found`);
    }

    const totalRooms = body.room_selections.length;
    const totalGuests = body.room_selections.reduce(
      (sum, r) => sum + r.adults + r.children,
      0
    );

    if (totalRooms >= env.GROUP_MIN_ROOMS || totalGuests >= env.GROUP_MIN_GUESTS) {
      return {
        priced: false as const,
        reason: 'group_request' as const,
        group_request: {
          whatsapp_url: `https://wa.me/${env.VUELITOS_WHATSAPP_NUMBER}?text=${encodeURIComponent(`Cotizacion grupal ${hotel.name}`)}`,
          email: 'reservas@vuelitos.com',
        },
      };
    }

    const window = parseStayWindow(body.check_in, body.check_out);
    if (!window) {
      throw new InvalidStayWindowError();
    }

    const fx = await ratesService.getLatestEffectiveRates();
    const bookingDate = env.PRICING_NOW || getCaracasWallDate();

    const pureSeasons: SeasonInput[] = hotel.seasons.map((s) => ({
      id: s.id,
      hotelId: s.hotelId,
      name: s.name,
      priority: s.priority,
      dateFrom: s.dateFrom.toISOString().slice(0, 10),
      dateTo: s.dateTo.toISOString().slice(0, 10),
      bookingFrom: s.bookingFrom ? s.bookingFrom.toISOString().slice(0, 10) : null,
      bookingTo: s.bookingTo ? s.bookingTo.toISOString().slice(0, 10) : null,
      isActive: s.isActive,
      rates: mapDbRatesToSeasonInput(s.rates, hotel.rooms, hotel.defaultCommissionPercent),
    }));

    const purePaymentRules = hotel.paymentRules.map((pr) => ({
      method: pr.method as any,
      ivaRate: Number(pr.ivaRate),
      surchargePercent: pr.surchargePercent ? Number(pr.surchargePercent) : null,
    }));

    const roomSelections = body.room_selections.map((rs) => ({
      roomTypeId: rs.room_type_id,
      adults: rs.adults,
      children: rs.children,
      childAges: rs.child_ages,
    }));

    const result = priceStay({
      checkIn: body.check_in,
      checkOut: body.check_out,
      mealPlan: body.meal_plan,
      roomSelections,
      baseCurrency: hotel.baseCurrency as any,
      isSoloDivisas: hotel.isSoloDivisas,
      seasons: pureSeasons,
      paymentRules: purePaymentRules,
      fx: fx as any,
      bookingDate,
    });

    if (!result.priced) {
      return {
        priced: false as const,
        reason: result.reason,
        min_nights_required: result.minNightsRequired,
      };
    }

    const effectiveSettings = await settingsService.getEffectiveCheckoutSettings(hotel.id);
    const cardAvailable = await settingsService.isStripeCardAvailable(hotel.id);
    const checkoutOptions = {
      pay_now: effectiveSettings.payNowEnabled,
      pay_at_hotel: effectiveSettings.payAtHotelEnabled,
      card: cardAvailable,
      payment_window_hours: effectiveSettings.paymentWindowHours,
    };

    let methods = result.methods;
    if (!cardAvailable) {
      methods = methods.filter((m: any) => m.method !== 'stripe_card');
    }

    return {
      priced: true as const,
      nights: result.nights,
      base_currency: result.baseCurrency,
      rooms: result.rooms.map((r) => ({
        room_type_id: r.roomTypeId,
        guests: r.guests,
        price: r.price,
      })),
      total: result.total,
      methods,
      checkout_options: checkoutOptions,
      exchange: fx,
    };
  }
}

export const catalogService = new CatalogService();
