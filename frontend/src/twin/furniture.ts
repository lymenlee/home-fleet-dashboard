// Furniture batch assets (Quaternius Furniture Pack, CC0 public domain): inlined into the bundle via ?raw —
// dev/prod static serving does not mount the public directory (uvicorn SPA fallback), so inlining is the only reliable path (v34.0)
import Bed from './assets/furniture/Bed.obj?raw';
import BedMtl from './assets/furniture/Bed.mtl?raw';
import BookCaseLarge from './assets/furniture/BookCaseLarge.obj?raw';
import BookCaseLargeMtl from './assets/furniture/BookCaseLarge.mtl?raw';
import Table from './assets/furniture/Table.obj?raw';
import TableMtl from './assets/furniture/Table.mtl?raw';
import Lamp from './assets/furniture/Lamp.obj?raw';
import LampMtl from './assets/furniture/Lamp.mtl?raw';
import Plant from './assets/furniture/Plant.obj?raw';
import PlantMtl from './assets/furniture/Plant.mtl?raw';
import Vase from './assets/furniture/Vase.obj?raw';
import VaseMtl from './assets/furniture/Vase.mtl?raw';
import Stool from './assets/furniture/Stool.obj?raw';
import StoolMtl from './assets/furniture/Stool.mtl?raw';

export type FurnAsset = { obj: string; mtl: string };
export const FURN_ASSETS: Record<string, FurnAsset> = {
  Bed: { obj: Bed, mtl: BedMtl },
  BookCaseLarge: { obj: BookCaseLarge, mtl: BookCaseLargeMtl },
  Table: { obj: Table, mtl: TableMtl },
  Lamp: { obj: Lamp, mtl: LampMtl },
  Plant: { obj: Plant, mtl: PlantMtl },
  Vase: { obj: Vase, mtl: VaseMtl },
  Stool: { obj: Stool, mtl: StoolMtl },
};
