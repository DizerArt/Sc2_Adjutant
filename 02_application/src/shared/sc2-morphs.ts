// Only these tracker forms identify what is being morphed. A generic Egg
// is ambiguous until a unit is born, so it gets no prediction in the roster.
export const cocoonProducts: ReadonlyMap<string, string> = new Map([
  ["BanelingCocoon", "Baneling"], ["RavagerCocoon", "Ravager"], ["BroodLordCocoon", "BroodLord"],
  ["LurkerMPEgg", "LurkerMP"], ["OverlordCocoon", "Overseer"], ["TransportOverlordCocoon", "OverlordTransport"],
]);
