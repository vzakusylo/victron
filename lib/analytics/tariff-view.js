//! Included by 02 Build analytics tab model.js.
function hourLabelFromKey(hourKey) {
    return hourKey.slice(11, 13) + ':00' + (hourKey.length > 13 ? ' ' + hourKey.slice(13) : '');
}

function kwText(watts) {
    return (Math.max(0, Number(watts) || 0) / 1000).toFixed(2);
}

function formatProfile(profile) {
    if (!profile) {
        return '';
    }

    return `tier ${profile.tier} (≤${kwText(profile.tierLimitW).replace(/\.?0+$/, '')} kW) | day ${profile.daySetpointW} W / ${profile.dayCurrentA} A`
        + ` | night +${profile.nightBonusPct}% ${profile.nightSetpointW} W / ${profile.nightCurrentA} A (billed ${profile.nightBillableW} W)`;
}

function buildTariffView(tariff) {
    if (!tariff || !tariff.summer || !tariff.winter) {
        return null;
    }

    const headroomWh = Number(tariff.todayPeakHeadroomWh) || 0;
    const peakHour = String(tariff.todayPeakHourKey || '');

    return {
        season: tariff.season,
        isWinter: tariff.season === 'WINTER',
        tier: tariff.tier,
        tierLimitKW: kwText(tariff.tierLimitW).replace(/\.?0+$/, ''),
        gridCurrentLimitA: tariff.gridCurrentLimitA,
        todayGridKWh: kwText(tariff.todayGridWh),
        todayRemainingKWh: kwText(tariff.todayRemainingWh),
        hourRemainingWh: Math.round(Number(tariff.hourRemainingWh) || 0),
        todayPeakKW: kwText(tariff.todayPeakBillableWh),
        todayPeakHour: peakHour ? hourLabelFromKey(peakHour) : '—',
        todayPeakHeadroomKW: (headroomWh / 1000).toFixed(2),
        todayPeakOk: headroomWh >= 0,
        monthKey: tariff.monthKey,
        monthTrackedDays: tariff.monthTrackedDays,
        monthTop3KW: (tariff.monthTopPeaksWh || []).map(kwText).join(' / ') || '—',
        monthTop3AverageKW: kwText(tariff.monthTop3AverageW),
        monthTier: tariff.monthTier,
        monthFitsTier: Boolean(tariff.monthFitsTier),
        summerText: `Summer from ${tariff.summerStart}: ${formatProfile(tariff.summer)}`,
        winterText: `Winter from ${tariff.winterStart}: ${formatProfile(tariff.winter)}`,
        nightOverTier: Boolean(tariff.summer.nightOverTier || tariff.winter.nightOverTier),
        switchText: tariff.seasonMode === 'forced'
            ? 'Season forced on the Constants page (TARIFF_SEASON_FORCE)'
            : (tariff.nextSwitchKey ? `Auto: ${tariff.nextSeason} from ${tariff.nextSwitchKey}` : 'Auto: summer all year (same start dates)')
    };
}
