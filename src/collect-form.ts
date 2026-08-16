/**
 * §6.6 Collect UI canon, adapted for the browser. Renders a multi-step form
 * into the mount element: address (step 1/4) → Street View (2/4, coverage-gated)
 * → property details (3/4) → consent (4/4) → "Address collected".
 *
 * The map / autocomplete / Street View use the Google Maps JavaScript API
 * (loaded on demand with `googleMapsApiKey`). Without a key the form degrades to
 * a manual address field. No verification happens here — on submit the form
 * hands back the collected `AddressData` (collect-only, mobile verifies).
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import type { AddressData, BusinessBranding } from './types';
import type { LocationProvider } from './location-provider';
import { svgIcon } from './icons';

type Gmaps = any;

interface FormConfig {
  googleMapsApiKey?: string;
  theme?: 'light' | 'dark' | 'system';
  locationProvider: LocationProvider;
  business?: BusinessBranding;
  /** Backend reference data for the Country/State dropdowns. The SDK embeds no
   * list of its own — when absent or on failure the fields degrade to free text. */
  fetchCountries?: () => Promise<Array<{ code: string; name: string }>>;
  fetchStates?: (countryCode: string) => Promise<Array<{ code: string; name: string }>>;
}

type SubmitFn = (input: {
  lat: number;
  lon: number;
  formattedAddress: string;
  placeId?: string;
  country?: string;
  state?: string;
  city?: string;
  propertyNumber?: string;
  streetName?: string;
  buildingColor?: string;
  directions?: string;
  streetviewPanoId?: string;
}) => Promise<AddressData>;



let mapsLoading: Promise<void> | null = null;

/**
 * How long to wait for the Google Maps JS API before giving up and falling
 * back to manual address entry.
 *
 * This bound is load-bearing. `CollectForm.start()` awaits this before its
 * first `render()`, and a blocked/hanging request to `maps.googleapis.com`
 * fires neither `onload` nor `onerror` — so without a timeout the promise
 * never settles and the widget renders *nothing*, indefinitely. Users behind
 * a firewall, captive portal, or ad-blocker would see a permanently blank
 * widget instead of the manual-entry fallback.
 */
const MAPS_LOAD_TIMEOUT_MS = 6000;

/** Load the Google Maps JS API once (idempotent). Rejects if it can't load in time. */
function loadMaps(apiKey: string): Promise<void> {
  const w = window as any;
  if (w.google?.maps) return Promise.resolve();
  if (mapsLoading) return mapsLoading;
  mapsLoading = new Promise<void>((resolve, reject) => {
    const s = document.createElement('script');
    s.src = `https://maps.googleapis.com/maps/api/js?key=${encodeURIComponent(apiKey)}&libraries=places`;
    s.async = true;
    const timer = setTimeout(() => {
      // Let a later attempt retry rather than caching this rejection forever.
      mapsLoading = null;
      reject(new Error('Google Maps load timed out'));
    }, MAPS_LOAD_TIMEOUT_MS);
    s.onload = () => {
      clearTimeout(timer);
      resolve();
    };
    s.onerror = () => {
      clearTimeout(timer);
      mapsLoading = null;
      reject(new Error('Failed to load Google Maps'));
    };
    document.head.appendChild(s);
  });
  return mapsLoading;
}

interface State {
  lat?: number;
  lon?: number;
  formattedAddress: string;
  placeId?: string;
  streetviewPanoId?: string;
  // Address components — auto-filled from the geocoded map pin, then editable.
  country: string;
  region: string; // state / province / administrative area
  city: string;
  propertyNumber: string;
  streetName: string;
  buildingColor: string;
  directions: string;
}

export class CollectForm {
  private readonly mount: HTMLElement;
  private readonly config: FormConfig;
  private readonly submitFn: SubmitFn;
  private readonly onCancel: () => void;
  /** Called after a successful collect so the flow can show its unified success. */
  private readonly onComplete?: (address: AddressData) => void;
  /**
   * Step 1 has no previous step of its own, so without this the only way out of
   * the collect form is the header `✕` — there is no route back to the screen
   * that opened it. The flow supplies it; when absent, step 1 shows no Back.
   */
  private readonly onBack?: () => void;
  private readonly state: State = {
    formattedAddress: '',
    country: '',
    region: '',
    city: '',
    propertyNumber: '',
    streetName: '',
    buildingColor: '',
    directions: '',
  };
  /** 0=address, 1=streetview, 2=details, 3=consent. */
  private step = 0;
  /** §6.6 step 5: "Current Location | Search Address" input tabs. */
  private addrMode: 'current' | 'search' = 'current';
  private mapsReady = false;
  private submitting = false;
  /**
   * True once the pin reflects a real choice — a granted location fix, a dragged
   * map, or a search selection. Until then we must NOT reverse-geocode the
   * default map centre (which would show a bogus "current" address).
   */
  private userPinned = false;
  /** Guards against firing the auto-locate request more than once. */
  private autoLocateTried = false;
  /** Backend reference data (null until loaded; the field is free text until then). */
  private countries: Array<{ code: string; name: string }> | null = null;
  private countriesLoading = false;
  /** Lazily-loaded states per ISO country code. */
  private readonly statesByCode: Record<string, Array<{ code: string; name: string }>> = {};
  private statesLoadingFor: string | null = null;

  constructor(
    mount: HTMLElement,
    config: FormConfig,
    submitFn: SubmitFn,
    onCancel: () => void,
    onComplete?: (address: AddressData) => void,
    onBack?: () => void,
  ) {
    this.mount = mount;
    this.config = config;
    this.submitFn = submitFn;
    this.onCancel = onCancel;
    this.onComplete = onComplete;
    this.onBack = onBack;
  }

  async start(): Promise<void> {
    injectStyles();
    if (this.config.googleMapsApiKey) {
      try {
        await loadMaps(this.config.googleMapsApiKey);
        this.mapsReady = true;
      } catch {
        this.mapsReady = false;
      }
    }
    this.render();
  }

  private get hasKey(): boolean {
    return this.mapsReady && !!this.config.googleMapsApiKey;
  }

  // ── Rendering ──

  private render(): void {
    this.mount.innerHTML = '';
    const root = el('div', 'iq-root');
    applyBrandingVars(root, this.config.business);
    root.appendChild(this.header());
    root.appendChild(this.indicator());
    const body = el('div', 'iq-body');
    root.appendChild(body);
    this.mount.appendChild(root);

    switch (this.step) {
      case 0:
        this.renderAddress(body);
        break;
      case 1:
        this.renderStreetView(body);
        break;
      case 2:
        this.renderDetails(body);
        break;
      case 3:
        this.renderConsent(body);
        break;
    }
  }

  private header(): HTMLElement {
    const h = el('div', 'iq-header');
    const close = el('button', 'iq-close');
    close.innerHTML = svgIcon('x', 18);
    close.setAttribute('aria-label', 'Close');
    close.onclick = () => this.onCancel();
    h.appendChild(close);
    return h;
  }

  /** §6.6 4-dot "Step X of 4" indicator. */
  private indicator(): HTMLElement {
    const wrap = el('div', 'iq-steps');
    for (let i = 0; i < 4; i++) {
      const dot = el('span', 'iq-dot' + (i <= this.step ? ' iq-dot-on' : ''));
      wrap.appendChild(dot);
    }
    const label = el('span', 'iq-step-label');
    label.textContent = `Step ${this.step + 1} of 4`;
    wrap.appendChild(label);
    return wrap;
  }

  private renderAddress(body: HTMLElement): void {
    body.appendChild(title('Your location', 'Search your address or drop a pin on the map.'));

    if (this.hasKey) {
      // §6.6 step 5: Current Location | Search Address tabs.
      const tabs = el('div', 'iq-tabs');
      (['current', 'search'] as const).forEach((m) => {
        const tab = el('button', 'iq-tab' + (this.addrMode === m ? ' iq-tab-on' : ''));
        tab.textContent = m === 'current' ? 'Current Location' : 'Search Address';
        tab.onclick = () => { this.addrMode = m; this.render(); };
        tabs.appendChild(tab);
      });
      body.appendChild(tabs);
    }

    if (this.hasKey && this.addrMode === 'search') {
      const search = inputEl('Search your address…');
      body.appendChild(search);
      const mapDiv = el('div', 'iq-map');
      body.appendChild(mapDiv);
      this.initMap(mapDiv, search as HTMLInputElement);
    } else if (this.hasKey) {
      const mapDiv = el('div', 'iq-map');
      body.appendChild(mapDiv);
      this.initMap(mapDiv, document.createElement('input'));
    }

    if (this.addrMode === 'current' || !this.hasKey) {
      const useLoc = button('Use my current location', 'iq-secondary');
      useLoc.onclick = () => this.useCurrentLocation();
      body.appendChild(useLoc);
    }

    body.appendChild(label('Formatted address'));
    const addr = el('div', 'iq-readonly');
    addr.id = 'iq-addr';
    addr.textContent = this.state.formattedAddress || 'Move the map or search to set your address.';
    body.appendChild(addr);

    if (!this.hasKey) {
      // Manual fallback.
      const manual = inputEl('e.g. 1 Marina, Lagos Island, Lagos');
      (manual as HTMLInputElement).value = this.state.formattedAddress;
      manual.oninput = (e) => { this.state.formattedAddress = (e.target as HTMLInputElement).value; };
      body.appendChild(manual);
    }

    body.appendChild(this.footer('Continue', () => this.continueFromAddress(), this.onBack));
  }

  private renderStreetView(body: HTMLElement): void {
    body.appendChild(title('Confirm your building', 'Drag the view to frame your building, then confirm.'));
    const pano = el('div', 'iq-pano');
    body.appendChild(pano);
    if (this.hasKey && this.state.lat != null && this.state.lon != null) {
      const g: Gmaps = (window as any).google;
      const sv = new g.maps.StreetViewPanorama(pano, {
        position: { lat: this.state.lat, lng: this.state.lon },
        pov: { heading: 0, pitch: 0 },
        addressControl: false,
        fullscreenControl: false,
      });
      try { this.state.streetviewPanoId = sv.getPano?.() ?? this.state.streetviewPanoId; } catch { /* ignore */ }
    }
    body.appendChild(this.footer('Confirm', () => { this.step = 2; this.render(); }, () => { this.step = 0; this.render(); }));
  }

  private renderDetails(body: HTMLElement): void {
    body.appendChild(title('Property details', 'Confirm your address and help us identify your building.'));

    // — Address: pre-filled from the selected map pin, but editable. —
    // Country/State are reference data owned by the backend
    // (`/api/v1/reference/countries[/{code}/states]`, cached). The SDK embeds no
    // country or subdivision list — stale reference data in a shipped bundle is
    // worse than none. Until the list arrives (or if the backend is unreachable)
    // the field degrades to free text, exactly like `stateField` does.
    this.ensureCountries();
    body.appendChild(section('Address'));

    // Continue is gated on every required field; `refresh` re-evaluates it live as
    // the user types/selects, without re-rendering the whole step (which would
    // steal input focus). Only "Nearby landmark" is optional.
    let continueBtn: HTMLButtonElement | null = null;
    const isValid = () =>
      !!(
        this.state.country.trim() &&
        this.state.region.trim() &&
        this.state.city.trim() &&
        this.state.streetName.trim() &&
        this.state.propertyNumber.trim() &&
        this.state.buildingColor.trim()
      );
    const refresh = () => { if (continueBtn) continueBtn.disabled = !isValid(); };

    const countryNames = this.countries?.map((c) => c.name) ?? [];
    body.appendChild(
      countryNames.length
        ? this.comboField('Country', 'country', countryNames, {
            onInput: refresh,
            onSelect: () => {
              // Country changed → any state from the old country no longer applies.
              this.state.region = '';
              this.render();
            },
          })
        : this.textField('Country', 'country', 'Country', refresh),
    );
    const row = el('div', 'iq-row');
    row.appendChild(this.stateField(refresh));
    row.appendChild(this.textField('City', 'city', 'City', refresh));
    body.appendChild(row);
    body.appendChild(this.textField('Street name', 'streetName', 'Street name', refresh));

    // — Building —
    body.appendChild(section('Building'));
    body.appendChild(this.textField('House / building number', 'propertyNumber', 'e.g. 12B', refresh));
    body.appendChild(this.textField('Building color', 'buildingColor', 'e.g. White', refresh));
    body.appendChild(this.textField('Nearby landmark / directions (optional)', 'directions', 'Nearby landmark'));

    const f = el('div', 'iq-footer');
    const back = button('Back', 'iq-secondary');
    back.onclick = () => { this.step = 0; this.render(); };
    f.appendChild(back);
    continueBtn = button('Continue', 'iq-primary');
    continueBtn.disabled = !isValid();
    continueBtn.onclick = () => { if (isValid()) { this.step = 3; this.render(); } };
    f.appendChild(continueBtn);
    body.appendChild(f);
  }

  /** A labelled text input bound to a string field of `state`. */
  private textField(labelText: string, key: 'country' | 'region' | 'city' | 'streetName' | 'propertyNumber' | 'buildingColor' | 'directions', placeholder: string, onInput?: () => void): HTMLElement {
    const wrap = el('div', 'iq-field');
    wrap.appendChild(label(labelText));
    const i = inputEl(placeholder) as HTMLInputElement;
    i.value = this.state[key];
    i.oninput = (e) => { this.state[key] = (e.target as HTMLInputElement).value; onInput?.(); };
    wrap.appendChild(i);
    return wrap;
  }

  /**
   * The State control: a searchable combobox of the selected country's
   * subdivisions when the backend has them, else a free-text field. Subdivisions
   * are backend reference data — the SDK embeds no list of its own.
   */
  private stateField(onInput?: () => void): HTMLElement {
    // Resolve the ISO code for the chosen country, then lazy-load its subdivisions.
    const code = this.countries?.find((c) => c.name === this.state.country)?.code;
    if (code) {
      this.ensureStates(code);
      const list = this.statesByCode[code];
      if (list && list.length) return this.comboField('State', 'region', list.map((s) => s.name), { onInput });
      // Loaded-but-empty (country has no subdivisions) or still loading → free text.
    }
    return this.textField('State', 'region', 'State / province', onInput);
  }

  /** Load the country list once (cached upstream); re-render when it arrives. */
  private ensureCountries(): void {
    if (this.countries || this.countriesLoading || !this.config.fetchCountries) return;
    this.countriesLoading = true;
    void this.config
      .fetchCountries()
      .then((list) => {
        this.countriesLoading = false;
        if (list && list.length) {
          this.countries = list;
          if (this.step === 2) this.render();
        }
      })
      .catch(() => { this.countriesLoading = false; });
  }

  /** Lazy-load one country's states (cached upstream); re-render when they arrive. */
  private ensureStates(code: string): void {
    if (!code || !this.config.fetchStates) return;
    if (this.statesByCode[code] || this.statesLoadingFor === code) return;
    this.statesLoadingFor = code;
    void this.config
      .fetchStates(code)
      .then((list) => {
        this.statesLoadingFor = null;
        this.statesByCode[code] = list ?? [];
        if (this.step === 2) this.render();
      })
      .catch(() => { this.statesLoadingFor = null; });
  }

  /**
   * A searchable combobox bound to a string field of `state`. Type to filter;
   * click or ↑/↓ + Enter to pick, Esc to close. Accepts free text too, so a
   * geocoded value we don't have in our reference list still round-trips.
   */
  private comboField(
    labelText: string,
    key: 'country' | 'region',
    options: string[],
    opts?: { onInput?: () => void; onSelect?: () => void },
  ): HTMLElement {
    const wrap = el('div', 'iq-field');
    wrap.appendChild(label(labelText));
    const combo = el('div', 'iq-combo');
    const input = inputEl(`Search ${labelText.toLowerCase()}`) as HTMLInputElement;
    input.classList.add('iq-combo-input');
    input.value = this.state[key];
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('role', 'combobox');
    input.setAttribute('aria-expanded', 'false');
    const menu = el('div', 'iq-combo-menu');
    menu.setAttribute('role', 'listbox');

    let activeIdx = -1;
    let filtered: string[] = options;
    const isOpen = () => combo.classList.contains('iq-open');
    const close = () => { combo.classList.remove('iq-open'); input.setAttribute('aria-expanded', 'false'); activeIdx = -1; };
    const open = () => { combo.classList.add('iq-open'); input.setAttribute('aria-expanded', 'true'); };

    const renderMenu = () => {
      const q = input.value.trim().toLowerCase();
      filtered = q ? options.filter((o) => o.toLowerCase().includes(q)) : options;
      menu.innerHTML = '';
      if (!filtered.length) {
        const empty = el('div', 'iq-combo-empty');
        empty.textContent = 'No matches';
        menu.appendChild(empty);
        return;
      }
      filtered.forEach((o, i) => {
        const opt = el('div', 'iq-combo-option');
        opt.textContent = o;
        opt.setAttribute('role', 'option');
        if (i === activeIdx) opt.classList.add('iq-active');
        if (o === this.state[key]) opt.classList.add('iq-selected');
        // mousedown fires before the input's blur, so the menu is still open.
        opt.onmousedown = (e) => { e.preventDefault(); commit(o); };
        menu.appendChild(opt);
      });
    };

    const commit = (val: string) => {
      input.value = val;
      this.state[key] = val;
      close();
      opts?.onInput?.();
      opts?.onSelect?.();
    };

    input.oninput = () => {
      this.state[key] = input.value; // free text round-trips
      activeIdx = -1;
      open();
      renderMenu();
      opts?.onInput?.();
    };
    input.onfocus = () => { open(); renderMenu(); };
    input.onblur = () => { setTimeout(close, 120); };
    input.onkeydown = (e) => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (!isOpen()) { open(); renderMenu(); }
        if (!filtered.length) return;
        activeIdx = e.key === 'ArrowDown'
          ? (activeIdx + 1) % filtered.length
          : (activeIdx - 1 + filtered.length) % filtered.length;
        renderMenu();
        (menu.children[activeIdx] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter') {
        const pick = filtered[activeIdx];
        if (isOpen() && pick) { e.preventDefault(); commit(pick); }
      } else if (e.key === 'Escape') {
        close();
      }
    };

    const chevron = el('div', 'iq-combo-chevron');
    chevron.innerHTML = "<svg xmlns='http://www.w3.org/2000/svg' width='18' height='18' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'><path d='M6 9l6 6 6-6'/></svg>";
    chevron.onmousedown = (e) => {
      e.preventDefault();
      if (isOpen()) { close(); } else { input.focus(); open(); renderMenu(); }
    };

    combo.appendChild(input);
    combo.appendChild(chevron);
    combo.appendChild(menu);
    wrap.appendChild(combo);
    return wrap;
  }

  private renderConsent(body: HTMLElement): void {
    body.appendChild(title('Almost done!', 'Review and confirm to collect your address.'));
    const row = el('label', 'iq-consent');
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    const span = el('span', '');
    span.textContent =
      this.config.business?.consentCopy ??
      'I consent to AddressIQ collecting my address.';
    row.appendChild(cb);
    row.appendChild(span);
    body.appendChild(row);
    const submit = this.footer(this.submitting ? 'Submitting…' : 'Collect address', () => {
      if (cb.checked && !this.submitting) void this.doSubmit();
    }, () => { this.step = 2; this.render(); });
    body.appendChild(submit);
  }

  // ── Behavior ──

  private initMap(mapDiv: HTMLElement, search: HTMLInputElement): void {
    const g: Gmaps = (window as any).google;
    const center = { lat: this.state.lat ?? 6.5244, lng: this.state.lon ?? 3.3792 };
    const map = new g.maps.Map(mapDiv, { center, zoom: 16, disableDefaultUI: true, gestureHandling: 'greedy' });
    // Fixed centre pin — its tip marks the chosen point as the user drags the map.
    const pin = el('div', 'iq-map-pin');
    pin.innerHTML = svgIcon('map-pin', 40);
    mapDiv.appendChild(pin);
    const geocoder = new g.maps.Geocoder();

    // Dragging the map is an explicit choice — from now on, geocode the centre.
    map.addListener('dragend', () => { this.userPinned = true; });

    map.addListener('idle', () => {
      const c = map.getCenter();
      this.state.lat = c.lat();
      this.state.lon = c.lng();
      this.state.placeId = undefined;
      // Don't reverse-geocode the default view — only once the pin means something.
      if (!this.userPinned) return;
      geocoder.geocode({ location: { lat: this.state.lat, lng: this.state.lon } }, (res: any[], status: string) => {
        if (status === 'OK' && res[0]) this.applyGeocode(res[0]);
      });
    });

    // On entering the address step, ask the location provider for the current
    // fix and centre the map there (browser prompts here; a native shell returns
    // its Always/Precise fix over the bridge). If denied, the user can drag or search.
    if (this.state.lat == null && !this.autoLocateTried) {
      this.autoLocateTried = true;
      void this.config.locationProvider
        .getCurrentPosition()
        .then((fix) => {
          this.userPinned = true;
          this.state.lat = fix.lat;
          this.state.lon = fix.lon;
          this.state.placeId = undefined;
          map.setCenter({ lat: fix.lat, lng: fix.lon }); // → idle → geocode
        })
        .catch(() => { /* denied/unavailable — search or drop a pin instead */ });
    }

    const ac = new g.maps.places.Autocomplete(search, {
      fields: ['geometry', 'formatted_address', 'place_id', 'address_components'],
    });
    ac.addListener('place_changed', () => {
      const place = ac.getPlace();
      if (place.geometry?.location) {
        this.userPinned = true;
        this.state.lat = place.geometry.location.lat();
        this.state.lon = place.geometry.location.lng();
        this.state.placeId = place.place_id;
        this.applyGeocode(place);
        map.setCenter(place.geometry.location);
      }
    });
  }

  private setFormatted(addr: string): void {
    this.state.formattedAddress = addr;
    const node = this.mount.querySelector('#iq-addr');
    if (node) node.textContent = addr || 'Move the map or search to set your address.';
  }

  /**
   * Apply a Google geocode / place result: update the formatted address and
   * pull structured components (country / state / city / street) into state so
   * the Property-details fields are pre-filled — still fully editable there.
   */
  private applyGeocode(result: { formatted_address?: string; address_components?: any[] }): void {
    this.setFormatted(result.formatted_address ?? '');
    const comps = result.address_components ?? [];
    const pick = (...types: string[]): string => {
      for (const t of types) {
        const c = comps.find((x) => Array.isArray(x.types) && x.types.includes(t));
        if (c?.long_name) return c.long_name;
      }
      return '';
    };
    const country = pick('country');
    const region = pick('administrative_area_level_1');
    const city = pick('locality', 'postal_town', 'administrative_area_level_2', 'sublocality');
    const route = pick('route');
    const streetNumber = pick('street_number');
    if (country) this.state.country = country;
    if (region) this.state.region = region;
    if (city) this.state.city = city;
    if (route) this.state.streetName = route;
    if (streetNumber) this.state.propertyNumber = streetNumber;
  }

  private useCurrentLocation(): void {
    // Location comes from the injected provider — browser geolocation in a plain
    // browser, or the native shell (Always/Precise) inside a webview.
    void this.config.locationProvider
      .getCurrentPosition()
      .then((fix) => {
        this.userPinned = true;
        this.state.lat = fix.lat;
        this.state.lon = fix.lon;
        this.state.placeId = undefined;
        if (this.hasKey) {
          const g: Gmaps = (window as any).google;
          new g.maps.Geocoder().geocode({ location: { lat: this.state.lat, lng: this.state.lon } }, (res: any[], status: string) => {
            if (status === 'OK' && res[0]) this.applyGeocode(res[0]);
          });
        }
        this.render();
      })
      .catch(() => { /* provider unavailable/denied — user can still search/type */ });
  }

  private continueFromAddress(): void {
    if (this.state.lat == null || this.state.lon == null) return;
    // Require a real address choice, not just the default map centre.
    if (!this.state.formattedAddress) return;
    // §6.6 step 6 is coverage-gated: show Street View only when a panorama exists.
    if (this.hasKey) {
      const g: Gmaps = (window as any).google;
      new g.maps.StreetViewService().getPanorama(
        { location: { lat: this.state.lat, lng: this.state.lon }, radius: 50 },
        (_data: any, status: string) => {
          this.step = status === 'OK' ? 1 : 2;
          this.render();
        },
      );
      return;
    }
    this.step = 2;
    this.render();
  }

  private async doSubmit(): Promise<void> {
    if (this.state.lat == null || this.state.lon == null) return;
    this.submitting = true;
    this.render();
    try {
      const address = await this.submitFn({
        lat: this.state.lat,
        lon: this.state.lon,
        formattedAddress: this.state.formattedAddress,
        placeId: this.state.placeId,
        country: this.state.country || undefined,
        state: this.state.region || undefined,
        city: this.state.city || undefined,
        propertyNumber: this.state.propertyNumber,
        streetName: this.state.streetName,
        buildingColor: this.state.buildingColor,
        directions: this.state.directions || undefined,
        streetviewPanoId: this.state.streetviewPanoId,
      });
      if (this.onComplete) this.onComplete(address);
      else this.renderSuccess();
    } catch {
      this.submitting = false;
      this.render();
    }
  }

  private renderSuccess(): void {
    this.mount.innerHTML = '';
    const root = el('div', 'iq-root iq-success');
    root.appendChild(title('Address collected', 'Your address has been saved.'));
    this.mount.appendChild(root);
  }

  private footer(primary: string, onPrimary: () => void, onBack?: () => void): HTMLElement {
    const f = el('div', 'iq-footer');
    if (onBack) {
      const back = button('Back', 'iq-secondary');
      back.onclick = onBack;
      f.appendChild(back);
    }
    const btn = button(primary, 'iq-primary');
    btn.onclick = onPrimary;
    f.appendChild(btn);
    return f;
  }
}

// ── Tiny DOM helpers ──

export function el(tag: string, className: string): HTMLElement {
  const e = document.createElement(tag);
  if (className) e.className = className;
  return e;
}

export function title(t: string, sub: string): HTMLElement {
  const wrap = el('div', 'iq-title');
  const h = el('div', 'iq-h');
  h.textContent = t;
  const s = el('div', 'iq-sub');
  s.textContent = sub;
  wrap.appendChild(h);
  wrap.appendChild(s);
  return wrap;
}

function label(text: string): HTMLElement {
  const l = el('div', 'iq-label');
  l.textContent = text;
  return l;
}

/** A small section heading that groups related fields. */
function section(text: string): HTMLElement {
  const s = el('div', 'iq-section');
  s.textContent = text;
  return s;
}

function inputEl(placeholder: string): HTMLElement {
  const i = document.createElement('input');
  i.className = 'iq-input';
  i.placeholder = placeholder;
  return i;
}

export function button(text: string, className: string): HTMLButtonElement {
  const b = document.createElement('button');
  b.className = `iq-btn ${className}`;
  b.textContent = text;
  return b;
}

/**
 * Apply the tenant's theme to a widget root: primary/secondary colour via CSS
 * vars, corner style via `--iq-radius`, and the outline treatment via a class.
 * Shared by the Collect UI and the full flow so both honour every branding field.
 */
export function applyBrandingVars(
  root: HTMLElement,
  business?: {
    primaryColor?: string;
    secondaryColor?: string;
    borderRadius?: 'rounded' | 'more-rounded' | 'pill';
    buttonStyle?: 'filled' | 'outline';
  },
): void {
  if (!business) return;
  if (business.primaryColor) root.style.setProperty('--iq-primary', business.primaryColor);
  if (business.secondaryColor) root.style.setProperty('--iq-secondary', business.secondaryColor);
  const radius =
    business.borderRadius === 'pill' ? '9999px' :
    business.borderRadius === 'more-rounded' ? '14px' :
    business.borderRadius === 'rounded' ? '10px' : '';
  if (radius) root.style.setProperty('--iq-radius', radius);
  if (business.buttonStyle === 'outline') root.classList.add('iq-outline');
}

/** Inject the default IQCollect stylesheet once (partners can override via CSS). */
export function injectStyles(): void {
  if (document.getElementById('iq-styles')) return;
  const style = document.createElement('style');
  style.id = 'iq-styles';
  style.textContent = `
.iq-root,.iq-root *{box-sizing:border-box}
.iq-root{font-family:system-ui,-apple-system,sans-serif;width:100%;max-width:480px;min-height:100%;box-sizing:border-box;margin:0 auto;color:#111827;display:flex;flex-direction:column;gap:14px;padding:16px}
.iq-header{display:flex;justify-content:flex-end}
.iq-close{border:0;background:none;cursor:pointer;color:#6b7280;padding:4px;display:flex}
.iq-close svg{display:block}
.iq-steps{display:flex;align-items:center;gap:6px}
.iq-dot{width:8px;height:8px;border-radius:4px;background:#e5e7eb;transition:width .2s}
.iq-dot-on{width:20px;background:var(--iq-primary,#ff6b35)}
.iq-step-label{margin-left:auto;font-size:13px;font-weight:600;color:#6b7280}
.iq-body{display:flex;flex-direction:column;gap:12px;flex:1 1 auto}
.iq-tabs{display:flex;gap:8px}
.iq-tab{flex:1;padding:10px;border:1px solid #e5e7eb;border-radius:10px;background:#fff;font-size:13px;font-weight:600;color:#6b7280;cursor:pointer}
.iq-tab-on{border-color:var(--iq-primary,#ff6b35);color:var(--iq-primary,#ff6b35)}
.iq-h{font-size:22px;font-weight:800}
.iq-sub{font-size:14px;color:#6b7280}
.iq-label{font-size:14px;font-weight:600}
.iq-readonly{border:1px solid #e5e7eb;border-radius:12px;padding:14px;background:#f9fafb;font-size:16px;min-height:20px}
/* font-size must be >=16px: iOS auto-zooms the page when focusing a smaller input. */
.iq-input{border:1px solid #d1d5db;border-radius:12px;padding:12px 14px;font-size:16px;width:100%;box-sizing:border-box;background:#fff;color:#111827;transition:border-color .15s,box-shadow .15s}
.iq-input:focus{outline:none;border-color:var(--iq-primary,#ff6b35);box-shadow:0 0 0 3px color-mix(in srgb, var(--iq-primary,#ff6b35) 22%, transparent)}
.iq-combo{position:relative}
.iq-combo-input{padding-right:40px}
.iq-combo-chevron{position:absolute;top:0;right:0;height:100%;width:40px;display:flex;align-items:center;justify-content:center;color:#6b7280;cursor:pointer}
.iq-combo-chevron svg{display:block;transition:transform .2s}
.iq-combo.iq-open .iq-combo-chevron svg{transform:rotate(180deg)}
.iq-combo-menu{position:absolute;z-index:30;top:calc(100% + 6px);left:0;right:0;max-height:220px;overflow-y:auto;background:#fff;border:1px solid #e5e7eb;border-radius:12px;box-shadow:0 12px 32px rgba(0,0,0,.14);padding:6px;display:none}
.iq-combo.iq-open .iq-combo-menu{display:block}
.iq-combo-option{padding:10px 12px;border-radius:8px;font-size:15px;line-height:1.2;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.iq-combo-option:hover,.iq-combo-option.iq-active{background:#f3f4f6}
.iq-combo-option.iq-selected{color:var(--iq-primary,#ff6b35);font-weight:600}
.iq-combo-empty{padding:10px 12px;font-size:14px;color:#9ca3af}
.iq-map,.iq-pano{height:240px;border-radius:14px;border:1px solid #e5e7eb;overflow:hidden}
.iq-map{position:relative}
.iq-map-pin{position:absolute;left:50%;top:50%;transform:translate(-50%,-100%);pointer-events:none;z-index:5;color:var(--iq-primary,#ff6b35)}
.iq-map-pin svg{display:block;filter:drop-shadow(0 2px 2px rgba(0,0,0,.35))}
.iq-section{font-size:12px;font-weight:700;text-transform:uppercase;letter-spacing:.05em;color:#9ca3af;margin-top:6px}
.iq-field{display:flex;flex-direction:column;gap:6px}
.iq-row{display:flex;gap:10px}
.iq-row>*{flex:1;min-width:0}
.iq-consent{display:flex;gap:10px;align-items:flex-start;font-size:14px}
.iq-footer{display:flex;gap:12px;margin-top:auto}
.iq-btn{flex:1;border:0;border-radius:var(--iq-radius,12px);padding:14px;font-size:15px;font-weight:600;cursor:pointer}
.iq-btn:disabled{opacity:.45;cursor:not-allowed}
.iq-primary{background:var(--iq-primary,#ff6b35);color:#fff}
.iq-secondary{background:#f3f4f6;color:var(--iq-secondary,#111827)}
.iq-outline .iq-primary{background:transparent;color:var(--iq-primary,#ff6b35);border:1.5px solid var(--iq-primary,#ff6b35)}
`;
  document.head.appendChild(style);
}
