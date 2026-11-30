import { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service, Characteristic } from 'homebridge';
import axios from 'axios';
import fs from 'fs';
import path from 'path';
import moment from 'moment-timezone';

const PLUGIN_NAME = 'homebridge-tempo';
const PLATFORM_NAME = 'Tempo';
const VALID_COLORS = new Set(['BLUE', 'WHITE', 'RED']);
const RETRY_DELAY_MINUTES = 15; // Nouvel essai si RTE n'a pas fourni les couleurs attendues
const J1_EXPECTED_HOUR = 11; // Heure à partir de laquelle la couleur du lendemain doit être connue
const CACHE_FILE = 'homebridge-tempo-cache.json';
const HTTP_TIMEOUT_MS = 30000;

interface TempoContext {
  colorCode: number;
  colorName: string;
  isHC: boolean | null;
  isJ1: boolean; // Nouveau: indique si c'est un contacteur J+1
}

class TempoPlatform implements DynamicPlatformPlugin {
  private readonly apiEndpoint = 'https://www.services-rte.com/cms/open_data/v1/tempo';
  private readonly accessories: Map<string, PlatformAccessory> = new Map();
  private dataTempo: { [key: string]: string } = {};
  private lastCodeJour: number = 0;
  private lastCodeJourJ1: number = 0; // Nouveau: code couleur pour J+1
  private dataUpdateTimer: NodeJS.Timeout | undefined;
  private dataUpdateRunning = false;

  private readonly log: Logging;
  private readonly config: PlatformConfig;
  private readonly api: API;

  constructor(
    log: Logging,
    config: PlatformConfig,
    api: API,
  ) {
    this.log = log;
    this.config = config;
    this.api = api;

    this.api.on('didFinishLaunching', async () => {
      this.initializeAccessories();
      this.loadCache();
      // Afficher tout de suite les couleurs déjà connues, sans attendre RTE
      if (this.getColorCodeForDate(this.getCurrentTempoDate()) !== 0) {
        this.updateTempoDayColor();
      }
      this.scheduleTempoDayColorUpdate();
      await this.refreshTempoData();
    });
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.log.info(`Loading accessory from cache: ${accessory.displayName}`);
    this.accessories.set(accessory.UUID, accessory);
  }

private initializeAccessories(): void {
  const defaultConfig = [
    // Contacteurs J (jour actuel)
    { colorCode: 3, colorName: this.config.jourRougeHPName || 'J Rouge HP', enabled: this.config.jourRougeHPEnabled !== false, isHC: false, isJ1: false },
    { colorCode: 2, colorName: this.config.jourBlancHPName || 'J Blanc HP', enabled: this.config.jourBlancHPEnabled !== false, isHC: false, isJ1: false },
    { colorCode: 1, colorName: this.config.jourBleuHPName || 'J Bleu HP', enabled: this.config.jourBleuHPEnabled !== false, isHC: false, isJ1: false },
    { colorCode: 3, colorName: this.config.jourRougeHCName || 'J Rouge HC', enabled: this.config.jourRougeHCEnabled !== false, isHC: true, isJ1: false },
    { colorCode: 2, colorName: this.config.jourBlancHCName || 'J Blanc HC', enabled: this.config.jourBlancHCEnabled !== false, isHC: true, isJ1: false },
    { colorCode: 1, colorName: this.config.jourBleuHCName || 'J Bleu HC', enabled: this.config.jourBleuHCEnabled !== false, isHC: true, isJ1: false },
    { colorCode: 3, colorName: this.config.jourRougeName || 'J Rouge', enabled: this.config.jourRougeEnabled !== false, isHC: null, isJ1: false },
    { colorCode: 2, colorName: this.config.jourBlancName || 'J Blanc', enabled: this.config.jourBlancEnabled !== false, isHC: null, isJ1: false },
    { colorCode: 1, colorName: this.config.jourBleuName || 'J Bleu', enabled: this.config.jourBleuEnabled !== false, isHC: null, isJ1: false },
    
    // Contacteurs J+1 (jour suivant) - sans distinction HC/HP
    { colorCode: 3, colorName: this.config.jourRougeJ1Name || 'J+1 Rouge', enabled: this.config.jourRougeJ1Enabled === true, isHC: null, isJ1: true },
    { colorCode: 2, colorName: this.config.jourBlancJ1Name || 'J+1 Blanc', enabled: this.config.jourBlancJ1Enabled === true, isHC: null, isJ1: true },
    { colorCode: 1, colorName: this.config.jourBleuJ1Name || 'J+1 Bleu', enabled: this.config.jourBleuJ1Enabled === true, isHC: null, isJ1: true },
  ];

  const existingAccessories = Array.from(this.accessories.values());
  const keepAccessories = new Set<string>();

  defaultConfig.forEach(data => {
    if (!data.enabled) {
      this.log.info(`Skipping disabled accessory: ${data.colorName}`);
      return;
    }

    // Générer un UUID unique qui inclut l'information J ou J+1
    const dayPrefix = data.isJ1 ? 'j1' : 'j0';
    const uuid = data.isHC !== null
      ? this.api.hap.uuid.generate(`tempo-${dayPrefix}-${data.colorCode}-${data.isHC ? 'HC' : 'HP'}`)
      : this.api.hap.uuid.generate(`tempo-${dayPrefix}-${data.colorCode}`);

    keepAccessories.add(uuid);

    let accessory = this.accessories.get(uuid);

    if (!accessory) {
      this.log.info(`Adding new accessory: ${data.colorName}`);
      accessory = new this.api.platformAccessory(data.colorName, uuid);
      this.setupAccessoryServices(accessory, data);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.set(uuid, accessory);
    } else {
      this.log.info(`Updating existing accessory: ${data.colorName}`);
      this.setupAccessoryServices(accessory, data);
    }
  });

  // Remove unused accessories
  existingAccessories
    .filter(accessory => !keepAccessories.has(accessory.UUID))
    .forEach(accessory => {
      this.log.info(`Removing unused accessory: ${accessory.displayName}`);
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.accessories.delete(accessory.UUID);
    });
}


private setupAccessoryServices(accessory: PlatformAccessory, data: TempoContext): void {
  const { colorCode, colorName, isHC, isJ1 } = data;
  const serviceSuffix = isHC !== null ? (isHC ? 'HC' : 'HP') : '';
  const daySuffix = isJ1 ? 'J+1' : 'J';

  const informationService = accessory.getService(this.api.hap.Service.AccessoryInformation) ||
    accessory.addService(this.api.hap.Service.AccessoryInformation);

  informationService
    .setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'HomeBridge Tempo')
    .setCharacteristic(this.api.hap.Characteristic.Model, `Tempo ${daySuffix} ${serviceSuffix}`);

  const sensorService = accessory.getService(this.api.hap.Service.ContactSensor) ||
    accessory.addService(this.api.hap.Service.ContactSensor, colorName, `tempo-${daySuffix}-${colorCode}-${serviceSuffix}`);

  sensorService
    .setCharacteristic(this.api.hap.Characteristic.Name, colorName)
    .setCharacteristic(this.api.hap.Characteristic.ConfiguredName, colorName);

  sensorService.getCharacteristic(this.api.hap.Characteristic.ContactSensorState)
    .onGet(() => {
      const currentCode = isJ1 ? this.lastCodeJourJ1 : this.lastCodeJour;
      
      if (isHC !== null) {
        return this.isCurrentTimeHC() === isHC && currentCode === colorCode;
      } else {
        return currentCode === colorCode;
      }
    });

  accessory.context.tempo = data;
}

  // Saison Tempo d'une date (AAAA-MM-JJ) : du 1er septembre au 31 août
  private getSeasonForDate(date: string): string {
    const year = Number(date.slice(0, 4));
    const month = Number(date.slice(5, 7));
    return month >= 9 ? `${year}-${year + 1}` : `${year - 1}-${year}`;
  }

  private getNextDate(date: string): string {
    return moment(date).add(1, 'days').format('YYYY-MM-DD');
  }

  private getCachePath(): string {
    return path.join(this.api.user.storagePath(), CACHE_FILE);
  }

  // Recharge les couleurs enregistrées, pour ne pas les perdre à chaque redémarrage
  private loadCache(): void {
    try {
      const cache: unknown = JSON.parse(fs.readFileSync(this.getCachePath(), 'utf8'));
      for (const [date, color] of Object.entries(cache as Record<string, unknown>)) {
        if (typeof color === 'string' && VALID_COLORS.has(color)) {
          this.dataTempo[date] = color;
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.log.warn(`Cache Tempo illisible, ignoré : ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  // Enregistre les couleurs du jour et du lendemain (écriture atomique)
  private saveCache(): void {
    const today = this.getCurrentTempoDate();
    const cache: { [key: string]: string } = {};
    for (const date of [today, this.getNextDate(today)]) {
      if (this.dataTempo[date]) {
        cache[date] = this.dataTempo[date];
      }
    }
    const file = this.getCachePath();
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(cache));
      fs.renameSync(tmp, file);
    } catch (error) {
      this.log.warn(`Cache Tempo non enregistré : ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Récupère les couleurs auprès de RTE et les fusionne dans dataTempo.
   * Les données déjà connues ne sont jamais effacées (cf. issue #8).
   * Retourne true si RTE a bien fourni la couleur du jour Tempo courant et, à partir
   * de 11h et jusqu'à 6h, si celle du lendemain est connue. Sinon il faut réessayer.
   */
  private async updateTempoData(): Promise<boolean> {
    const now = moment().tz('Europe/Paris').format();
    const today = this.getCurrentTempoDate();
    const tomorrow = this.getNextDate(today);
    const received = new Set<string>();

    // Une seule saison, sauf le 31 août où le lendemain appartient à la saison suivante
    for (const season of new Set([today, tomorrow].map(date => this.getSeasonForDate(date)))) {
      try {
        const response = await axios.get<{ values?: unknown }>(
          `${this.apiEndpoint}?season=${season}`,
          { timeout: HTTP_TIMEOUT_MS },
        );
        const values = response.data?.values;

        if (values && typeof values === 'object') {
          for (const [date, color] of Object.entries(values as Record<string, unknown>)) {
            if (typeof color === 'string' && VALID_COLORS.has(color)) {
              this.dataTempo[date] = color;
              received.add(date);
            }
          }
        } else {
          this.log.warn(`[${now}] Réponse RTE invalide (champ "values" absent), données précédentes conservées.`);
        }
      } catch (error) {
        this.log.error(`Erreur de mise à jour des données Tempo : ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    this.log.info(`[${now}] Tempo data updated (${received.size} jours reçus).`);
    if (received.size > 0) {
      this.saveCache();
    }

    // L'heure a pu passer 6h pendant l'appel : on vérifie par rapport au jour Tempo actuel
    const currentDay = this.getCurrentTempoDate();
    const nextDay = this.getNextDate(currentDay);
    if (!received.has(currentDay)) {
      const known = this.getColorCodeForDate(currentDay) !== 0;
      this.log.warn(`[${now}] Couleur du jour ${currentDay} absente de la réponse RTE` +
        `${known ? ' (couleur déjà connue conservée)' : ''}, nouvel essai dans ${RETRY_DELAY_MINUTES} min au plus.`);
      return false;
    }

    const hour = moment().tz('Europe/Paris').hour();
    const j1Expected = hour >= J1_EXPECTED_HOUR || hour < 6;
    if (j1Expected && this.getColorCodeForDate(nextDay) === 0) {
      this.log.warn(`[${now}] Couleur du lendemain ${nextDay} inconnue, nouvel essai dans ${RETRY_DELAY_MINUTES} min au plus.`);
      return false;
    }
    return true;
  }

  // Interroge RTE, met à jour les contacteurs puis programme l'appel suivant (un seul minuteur actif)
  private async refreshTempoData(isRetry = false): Promise<void> {
    if (this.dataUpdateRunning) {
      return;
    }
    this.dataUpdateRunning = true;
    if (this.dataUpdateTimer) {
      clearTimeout(this.dataUpdateTimer);
      this.dataUpdateTimer = undefined;
    }

    let success = false;
    try {
      success = await this.updateTempoData();
      // Lors d'un nouvel essai, ne rien republier (ni journaliser) si aucune couleur n'a changé
      const today = this.getCurrentTempoDate();
      const changed = this.getColorCodeForDate(today) !== this.lastCodeJour
        || this.getColorCodeForDate(this.getNextDate(today)) !== this.lastCodeJourJ1;
      if (!isRetry || changed) {
        this.updateTempoDayColor();
      }
    } catch (error) {
      this.log.error(`Erreur lors de la mise à jour Tempo : ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.dataUpdateRunning = false;
      // Toujours reprogrammer, même en cas d'erreur, pour ne jamais arrêter les mises à jour
      this.scheduleTempoDataUpdate(!success);
    }
  }

private updateTempoDayColor(): void {
  const today = this.getCurrentTempoDate();
  const tomorrow = moment(today).add(1, 'days').format('YYYY-MM-DD');
  
  const currentCodeJour = this.getColorCodeForDate(today);
  const currentCodeJourJ1 = this.getColorCodeForDate(tomorrow);

  // Mise à jour pour J
  if (this.lastCodeJour !== currentCodeJour) {
    this.lastCodeJour = currentCodeJour;
    this.log.info(`[${moment().tz('Europe/Paris').format()}] Couleur J mise à jour: ${currentCodeJour}`);
  }

  // Mise à jour pour J+1
  if (this.lastCodeJourJ1 !== currentCodeJourJ1) {
    this.lastCodeJourJ1 = currentCodeJourJ1;
    this.log.info(`[${moment().tz('Europe/Paris').format()}] Couleur J+1 mise à jour: ${currentCodeJourJ1}`);
  }

  // Mise à jour de tous les accessoires
  this.accessories.forEach(accessory => {
    const tempoContext = accessory.context.tempo as TempoContext;
    const targetCode = tempoContext.isJ1 ? this.lastCodeJourJ1 : this.lastCodeJour;

    // Vérifier si la couleur correspond
    let isActive = tempoContext.colorCode === targetCode;

    // Pour les contacteurs HC/HP, vérifier aussi la période horaire
    if (isActive && tempoContext.isHC !== null) {
      isActive = this.isCurrentTimeHC() === tempoContext.isHC;
    }

    const sensorService = accessory.getService(this.api.hap.Service.ContactSensor);
    if (sensorService) {
      sensorService
        .getCharacteristic(this.api.hap.Characteristic.ContactSensorState)
        .updateValue(isActive);
    }

    this.log.info(`${tempoContext.colorName} est maintenant ${isActive ? 'ACTIVÉ' : 'DÉSACTIVÉ'}`);
  });
}


  private getCurrentTempoDate(): string {
    const now = moment().tz('Europe/Paris');
    const hours = now.hours();

    if (hours < 6) {
      now.subtract(1, 'days');
    }

    return now.format('YYYY-MM-DD');
  }

  private getColorCodeForDate(date: string): number {
    const color = this.dataTempo[date];
    switch (color) {
      case 'BLUE':
        return 1;
      case 'WHITE':
        return 2;
      case 'RED':
        return 3;
      default:
        return 0;
    }
  }


  // Mise à jour depuis le site web RTE des couleurs des jours. Ici : 7h, 9h, 11h et 13h.
  // Si retrySoon, un nouvel essai est fait dans RETRY_DELAY_MINUTES (sans dépasser le prochain créneau).
  private scheduleTempoDataUpdate(retrySoon = false): void {
    const now = moment().tz('Europe/Paris');
    const updateHours = [7, 9, 11, 13];

    // Trouver la prochaine heure de mise à jour
    let nextUpdate = null;
    for (const hour of updateHours) {
      const candidate = moment().tz('Europe/Paris').startOf('day').add(hour, 'hours');
      if (now.isBefore(candidate)) {
        nextUpdate = candidate;
        break;
      }
    }

    // Si toutes les heures sont passées aujourd'hui, prendre la première demain
    if (!nextUpdate) {
      nextUpdate = moment().tz('Europe/Paris').startOf('day').add(1, 'days').add(updateHours[0], 'hours');
    }

    let isRetry = false;
    if (retrySoon) {
      const retryAt = now.clone().add(RETRY_DELAY_MINUTES, 'minutes');
      if (retryAt.isBefore(nextUpdate)) {
        nextUpdate = retryAt;
        isRetry = true;
      }
    }

    const timeUntilNextUpdate = nextUpdate.diff(now);
    this.dataUpdateTimer = setTimeout(() => this.refreshTempoData(isRetry), timeUntilNextUpdate);
  }

  private isCurrentTimeHC(): boolean {
  const now = moment().tz('Europe/Paris');
  const hour = now.hour();
  return hour >= 22 || hour < 6;
}

private scheduleTempoDayColorUpdate(): void {
  const now = moment().tz('Europe/Paris');
  let nextUpdate;

  if (this.isCurrentTimeHC()) {
    nextUpdate = now.clone().startOf('day').add(6, 'hours');
  } else {
    nextUpdate = now.clone().startOf('day').add(22, 'hours');
  }

  if (now.isAfter(nextUpdate)) {
    nextUpdate.add(1, 'days');
  }

  const timeUntilNextUpdate = nextUpdate.diff(now);
  setTimeout(() => {
    this.updateTempoDayColor();
    this.scheduleTempoDayColorUpdate();
    // Changement de jour à 6h : si la couleur est inconnue, interroger RTE sans attendre 7h
    if (this.lastCodeJour === 0) {
      this.refreshTempoData();
    }
  }, timeUntilNextUpdate);
}



}

export = (api: API) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, TempoPlatform);
};