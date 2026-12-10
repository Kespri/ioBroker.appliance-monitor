// This file extends the AdapterConfig type from "@iobroker/types"
// using the actual properties present in io-package.json
// in order to provide typings for adapter.config properties

import type { native } from '../io-package.json';

type _AdapterConfig = typeof native;

/** Row of an admin table (devices, Alexa devices, Fully Kiosk tablets, recipients): the fields differ per table */
type Row = Record<string, any>;

/** Tables are empty arrays in io-package.json, so their row type has to be given here */
type TableFields =
    | 'devices'
    | 'alexaDevices'
    | 'fullyDevices'
    | 'whatsappRecipients'
    | 'telegramRecipients'
    | 'pushoverRecipients'
    | 'signalRecipients'
    | 'emailRecipients'
    | 'matrixRecipients'
    | 'discordRecipients'
    | 'pushsaferRecipients'
    | 'ntfyRecipients';

declare global {
    namespace ioBroker {
        interface AdapterConfig extends Omit<_AdapterConfig, TableFields> {
            devices: Row[];
            alexaDevices: Row[];
            fullyDevices: Row[];
            whatsappRecipients: Row[];
            telegramRecipients: Row[];
            pushoverRecipients: Row[];
            signalRecipients: Row[];
            emailRecipients: Row[];
            matrixRecipients: Row[];
            discordRecipients: Row[];
            pushsaferRecipients: Row[];
            ntfyRecipients: Row[];
        }
    }
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};
