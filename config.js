'use strict';
/**
 * Einstellungen, die du später leicht anpassen kannst.
 * Neue Materialien oder Orte einfach hier ergänzen.
 */
module.exports = {
  // Dichte in g/cm³, Durchsatz in mm³/s (realistische Durchschnittswerte, keine Maximalwerte)
  MATERIALS: [
    { name: 'PLA', density: 1.24, flow: 8.0 },
    { name: 'PETG', density: 1.27, flow: 6.5 },
  ],
  LOCATIONS: ['Germering'],

  // Prusa Core One+ (Gen2): Bauraum X × Y × Z in mm
  PRINTER: { name: 'Prusa Core One+ (Gen2)', volume: [250, 220, 270] },

  // Annahmen für die Schätzung (0,4-mm-Düse, 0,2-mm-Schichten)
  SLICER: {
    layerHeight: 0.2,
    infill: 0.15,        // 15 % Füllung
    shellThickness: 1.2, // Wände + Boden/Deckel in mm
    supportDensity: 0.12,
    overhangAngleDeg: 45,
    secondsPerLayer: 5,  // Verfahrwege, Z-Hub, Lüfter-Wartezeit
    warmupMinutes: 10,   // Aufheizen + Bett-Vermessung
    filamentSurcharge: 1.2, // +20 % Sicherheitsaufschlag
  },
};
