import React, { useEffect, useState, useRef, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  StatusBar,
  Alert,
  Keyboard,
  Platform,
} from 'react-native';
import MapView, { Marker, Circle, Polyline, Region, MapType } from 'react-native-maps';
import * as Location from 'expo-location';

import { Coordinate, DestinationTarget, ParkingSpot, TurnManeuver, NavPhase, DriveRouteOption, CameraWarning, SpeedAlert, SpeedCamera, CameraDisplayMode, RoadHazard, SavedLocation } from '../src/types/parking';
import { scanNearbyParkingSpots, PARKING_SEARCH_RADIUS_METERS } from '../src/services/parkingScanner';
import { fetchMultiDriveRoutes, fetchWalkingRoute } from '../src/services/routingService';
import { SPEED_CAMERAS, getUpcomingCameraWarning, calculateSpeedFine } from '../src/services/cameraRadarService';
import { SearchBar } from '../src/components/SearchBar';
import { MapToolsMenu } from '../src/components/MapToolsMenu';
import { RouteDrawer } from '../src/components/RouteDrawer';
import { NavigationHUD } from '../src/components/NavigationHUD';
import { HazardReportModal } from '../src/components/HazardReportModal';
import { getReportedHazards, addReportedHazard, confirmHazard } from '../src/services/hazardService';
import { PoiPreviewCard } from '../src/components/PoiPreviewCard';
import { getFavorites, addFavorite, removeFavorite, isFavorite } from '../src/services/favoritesService';
import { voiceGuidance } from '../src/services/voiceGuidanceService';
import { ScratchMapOverlay } from '../src/components/ScratchMapOverlay';
import { MemeShakeModal } from '../src/components/MemeShakeModal';
import { useShakeDetector } from '../src/hooks/useShakeDetector';
import {
  loadExploredGeometry,
  addExploredCoordinate,
  ExploredGeometry,
} from '../src/services/scratchMapService';
import { startScratchMapTracking, stopScratchMapTracking } from '../src/services/scratchMapTracker';
import { getDistanceInMeters } from '../src/utils/distance';

const DEFAULT_COORDS: Coordinate = {
  latitude: 52.3676,
  longitude: 4.9041,
};

// A turn counts as reached once the car is this close to it, in meters.
const MANEUVER_REACHED_METERS = 40;
// Reaching the parking spot switches navigation to the walking leg, in meters.
const ARRIVAL_RADIUS_METERS = 50;

function calculateBearing(start: Coordinate, end: Coordinate): number {
  const startLat = (start.latitude * Math.PI) / 180;
  const startLng = (start.longitude * Math.PI) / 180;
  const endLat = (end.latitude * Math.PI) / 180;
  const endLng = (end.longitude * Math.PI) / 180;

  const dLng = endLng - startLng;
  const y = Math.sin(dLng) * Math.cos(endLat);
  const x =
    Math.cos(startLat) * Math.sin(endLat) -
    Math.sin(startLat) * Math.cos(endLat) * Math.cos(dLng);

  let bearing = (Math.atan2(y, x) * 180) / Math.PI;
  return (bearing + 360) % 360;
}

export default function MapScreen() {
  const mapRef = useRef<MapView | null>(null);
  const hasFittedRouteForDest = useRef<string | null>(null);
  const userCoordRef = useRef<Coordinate>(DEFAULT_COORDS);
  const lastPoiClickTimestamp = useRef(0);
  const [location, setLocation] = useState<Location.LocationObject | null>(null);
  const [region, setRegion] = useState<Region>({
    ...DEFAULT_COORDS,
    latitudeDelta: 0.015,
    longitudeDelta: 0.015,
  });

  // Search & Destination State
  const [destination, setDestination] = useState<DestinationTarget | null>(null);
  const [optimalSpot, setOptimalSpot] = useState<ParkingSpot | null>(null);
  const [selectedSpot, setSelectedSpot] = useState<ParkingSpot | null>(null);

  // Real Road-Following Route State (via OSRM with Live Traffic alternatives)
  const [availableDriveRoutes, setAvailableDriveRoutes] = useState<DriveRouteOption[]>([]);
  const [selectedDriveRoute, setSelectedDriveRoute] = useState<DriveRouteOption | null>(null);
  const [drivingPolyline, setDrivingPolyline] = useState<Coordinate[]>([]);
  const [walkingPolyline, setWalkingPolyline] = useState<Coordinate[]>([]);
  const [drivingStats, setDrivingStats] = useState({ km: '0 km', min: 0 });
  const [roadManeuvers, setRoadManeuvers] = useState<TurnManeuver[]>([]);

  // In-App Navigation State
  const [isNavigating, setIsNavigating] = useState(false);
  const [navPhase, setNavPhase] = useState<NavPhase>('driving');
  const [currentSpeed, setCurrentSpeed] = useState(48); // km/h
  const [isVoiceMuted, setIsVoiceMuted] = useState(false);
  const [maneuverIndex, setManeuverIndex] = useState(0);

  // Flitsmeister Radar & Speed Warning State
  const [speedLimit, setSpeedLimit] = useState(50); // km/h (dynamic according to road or speed camera)
  const [cameraWarning, setCameraWarning] = useState<CameraWarning | null>(null);

  // Map Controls State
  const [mapType, setMapType] = useState<MapType>('standard');
  const [showTraffic, setShowTraffic] = useState(true);
  const [showScratchMap, setShowScratchMap] = useState(false);
  // The location watcher is set up once, so it reads the toggle through a ref, not a stale closure.
  const showScratchMapRef = useRef(showScratchMap);
  showScratchMapRef.current = showScratchMap;
  const [cameraDisplayMode, setCameraDisplayMode] = useState<CameraDisplayMode>('always');
  const [exploredGeometry, setExploredGeometry] = useState<ExploredGeometry>(null);

  // Road Hazards State
  const [isHazardModalVisible, setIsHazardModalVisible] = useState(false);
  const [reportedHazards, setReportedHazards] = useState<RoadHazard[]>([]);

  // Places & POI State (Cafes, Restaurants, Apple Maps Points of Interest)
  const [selectedPoi, setSelectedPoi] = useState<DestinationTarget | null>(null);
  const [favoritesList, setFavoritesList] = useState<SavedLocation[]>([]);

  // 6 & 7 Shaking Meme Easter Egg State
  const [isMemeVisible, setIsMemeVisible] = useState(false);

  // Screen shake detector: triggers the 6 & 7 shaking meme when phone is shaken
  useShakeDetector({
    onShake: () => {
      setIsMemeVisible(true);
    },
    enabled: true,
  });

  // Load active road hazards & favorites on mount
  useEffect(() => {
    getReportedHazards().then(setReportedHazards);
    getFavorites().then(setFavoritesList);
  }, []);

  const handleNavigateToPoi = (place: DestinationTarget) => {
    setSelectedPoi(null);
    setDestination(place);
  };

  const handleToggleFavoritePoi = async (place: DestinationTarget) => {
    const isFav = isFavorite(place, favoritesList);
    let updated: SavedLocation[];
    if (isFav) {
      updated = await removeFavorite(place.id || place.name);
    } else {
      updated = await addFavorite(place);
    }
    setFavoritesList(updated);
  };

  const handleCycleCameraDisplayMode = () => {
    setCameraDisplayMode((prev) => {
      if (prev === 'always') return 'trip_only';
      if (prev === 'trip_only') return 'off';
      return 'always';
    });
  };

  const shouldShowCameraIcons =
    cameraDisplayMode === 'always' ||
    (cameraDisplayMode === 'trip_only' && (isNavigating || Boolean(destination)));

  const handleSubmitHazard = async (hazardData: Parameters<typeof addReportedHazard>[0]) => {
    const newHazard = await addReportedHazard(hazardData);
    setReportedHazards((prev) => [newHazard, ...prev]);

    if (!isVoiceMuted) {
      voiceGuidance.speakAnnouncement(`Melding geplaatst: ${newHazard.title} op ${newHazard.roadName}`);
    }

    Alert.alert(
      '⚠️ Melding Live!',
      `Je melding voor "${newHazard.title}" op ${newHazard.roadName} is succesvol uitgezonden.`,
      [{ text: 'OK' }]
    );
  };

  const handlePressHazard = (hazard: RoadHazard) => {
    Alert.alert(
      `⚠️ ${hazard.title}`,
      `Locatie: ${hazard.roadName}\nGemeld door: ${hazard.reporterLabel || 'Weggebruiker'}\n${hazard.note ? `Opmerking: ${hazard.note}\n` : ''}Bevestigingen: ${hazard.confirmations}x`,
      [
        {
          text: '👍 Bevestig Gevaar (+1)',
          onPress: async () => {
            const updated = await confirmHazard(hazard.id);
            setReportedHazards(updated);
          },
        },
        { text: 'Sluiten', style: 'cancel' },
      ]
    );
  };

  // Load persisted Scratch Map geometry. Tracking is NOT started here: background
  // location is requested only when the user switches the scratch map on.
  useEffect(() => {
    loadExploredGeometry().then((geo) => {
      if (geo) setExploredGeometry(geo);
    });
  }, []);

  // Background location is requested on the user's action, never at launch.
  const handleToggleScratchMap = async () => {
    if (showScratchMap) {
      setShowScratchMap(false);
      await stopScratchMapTracking();
      return;
    }
    setShowScratchMap(true);
    await startScratchMapTracking();
  };

  const userCoord: Coordinate = useMemo(() => {
    if (location) {
      return {
        latitude: location.coords.latitude,
        longitude: location.coords.longitude,
      };
    }
    return DEFAULT_COORDS;
  }, [location]);

  useEffect(() => {
    userCoordRef.current = userCoord;
  }, [userCoord.latitude, userCoord.longitude]);

  // Request foreground location permissions & start watch subscription
  useEffect(() => {
    let isMounted = true;
    let locSubscription: Location.LocationSubscription | null = null;

    async function initLocation() {
      try {
        const { status } = await Location.requestForegroundPermissionsAsync();
        if (status === Location.PermissionStatus.GRANTED) {
          const currentLoc = await Location.getCurrentPositionAsync({
            accuracy: Location.Accuracy.Balanced,
          });

          if (isMounted) {
            setLocation(currentLoc);
            const initialRegion: Region = {
              latitude: currentLoc.coords.latitude,
              longitude: currentLoc.coords.longitude,
              latitudeDelta: 0.012,
              longitudeDelta: 0.012,
            };
            setRegion(initialRegion);
            mapRef.current?.animateToRegion(initialRegion, 800);

            if (showScratchMapRef.current) {
              addExploredCoordinate(currentLoc.coords.latitude, currentLoc.coords.longitude).then((geo) => {
                if (isMounted && geo) setExploredGeometry(geo);
              });
            }
          }

          locSubscription = await Location.watchPositionAsync(
            {
              accuracy: Location.Accuracy.High,
              timeInterval: 1500,
              distanceInterval: 3,
            },
            (updatedLoc) => {
              if (isMounted) {
                setLocation(updatedLoc);
                if (updatedLoc.coords.speed && updatedLoc.coords.speed > 0) {
                  setCurrentSpeed(Math.round(updatedLoc.coords.speed * 3.6));
                }
                if (showScratchMapRef.current) {
                  addExploredCoordinate(updatedLoc.coords.latitude, updatedLoc.coords.longitude).then((geo) => {
                    if (isMounted && geo) setExploredGeometry(geo);
                  });
                }
              }
            }
          );
        }
      } catch (err) {
        // Fallback to default
      }
    }

    initLocation();

    return () => {
      isMounted = false;
      locSubscription?.remove();
    };
  }, []);

  // Scan Center: focuses on the destination if one is selected, else the user
  const scanCenter: Coordinate = destination ? destination.coordinate : userCoord;

  // Look up real public parking around the destination (OpenStreetMap via Overpass).
  // Runs once per destination, never on a GPS tick. A failed or empty lookup is
  // reported to the user - no spot is invented.
  useEffect(() => {
    if (!destination) {
      setOptimalSpot(null);
      setSelectedSpot(null);
      return;
    }

    let isMounted = true;
    const { name, coordinate } = destination;

    scanNearbyParkingSpots(coordinate)
      .then(({ optimalSpot: best }) => {
        if (!isMounted) return;
        setOptimalSpot(best);
        setSelectedSpot(best);
        if (!best) {
          Alert.alert(
            'No parking found',
            `OpenStreetMap lists no public parking within ${PARKING_SEARCH_RADIUS_METERS} m of ${name}.`
          );
        }
      })
      .catch(() => {
        if (!isMounted) return;
        setOptimalSpot(null);
        setSelectedSpot(null);
        Alert.alert(
          'Parking lookup failed',
          'Could not reach the OpenStreetMap parking database. Check your connection and try again.'
        );
      });

    return () => {
      isMounted = false;
    };
  }, [destination?.coordinate.latitude, destination?.coordinate.longitude, destination?.name]);

  // Fetch REAL ROAD-FOLLOWING ROUTES (via OSRM) with Live Traffic Alternatives
  useEffect(() => {
    let isMounted = true;

    async function loadRoadRoute() {
      if (!destination || !optimalSpot) {
        setAvailableDriveRoutes([]);
        setSelectedDriveRoute(null);
        setDrivingPolyline([]);
        setWalkingPolyline([]);
        setRoadManeuvers([]);
        return;
      }

      try {
        const startCoord = userCoordRef.current || userCoord;
        const [driveRoutes, walkCoords] = await Promise.all([
          fetchMultiDriveRoutes(startCoord, optimalSpot.coordinate),
          fetchWalkingRoute(optimalSpot.coordinate, destination.coordinate),
        ]);

        if (isMounted) {
          setAvailableDriveRoutes(driveRoutes);
          // Route #0 is always the fastest, most efficient route based on live traffic
          const fastestRoute = driveRoutes[0] || null;
          setSelectedDriveRoute(fastestRoute);

          if (fastestRoute) {
            setDrivingPolyline(fastestRoute.coordinates);
            setDrivingStats({
              km: fastestRoute.distanceKm,
              min: fastestRoute.durationMinutes,
            });
            setRoadManeuvers(fastestRoute.maneuvers);
          }
          setWalkingPolyline(walkCoords);

          // Fit camera smoothly over the full real road route ONCE per destination selection
          const destKey = `${destination.name}-${optimalSpot.id}`;
          if (
            fastestRoute &&
            fastestRoute.coordinates.length > 0 &&
            !isNavigating &&
            hasFittedRouteForDest.current !== destKey
          ) {
            hasFittedRouteForDest.current = destKey;
            const sampleStep = Math.max(1, Math.floor(fastestRoute.coordinates.length / 10));
            const keyWaypoints = fastestRoute.coordinates.filter((_, idx) => idx % sampleStep === 0);
            keyWaypoints.push(destination.coordinate);

            setTimeout(() => {
              mapRef.current?.fitToCoordinates(keyWaypoints, {
                edgePadding: { top: 160, right: 70, bottom: 330, left: 70 },
                animated: true,
              });
            }, 300);
          }
        }
      } catch (err) {
        // Handled inside routing service fallback
      }
    }

    loadRoadRoute();

    return () => {
      isMounted = false;
    };
  }, [destination?.name, optimalSpot?.id, isNavigating]);

  // Handle switching between alternative routes
  const handleSelectDriveRoute = (route: DriveRouteOption) => {
    setSelectedDriveRoute(route);
    setDrivingPolyline(route.coordinates);
    setDrivingStats({
      km: route.distanceKm,
      min: route.durationMinutes,
    });
    setRoadManeuvers(route.maneuvers);
  };

  // Turn-by-Turn Maneuvers along the real in-app road route
  const currentManeuver: TurnManeuver = useMemo(() => {
    if (navPhase === 'walking') {
      return {
        instruction: `Walk ${optimalSpot?.distanceToDestMeters || 180}m to ${destination?.name || 'Destination'}`,
        street: 'Pedestrian Walkway',
        distanceText: `${optimalSpot?.distanceToDestMeters || 180}m`,
        icon: '🚶',
      };
    }

    if (roadManeuvers.length > 0) {
      const index = Math.min(maneuverIndex, roadManeuvers.length - 1);
      return roadManeuvers[index];
    }

    return {
      instruction: `Follow highway to ${optimalSpot?.title || 'Parking Space'}`,
      street: 'Highway / Main route',
      distanceText: drivingStats.km,
      icon: '🚗',
    };
  }, [navPhase, maneuverIndex, roadManeuvers, optimalSpot, destination, drivingStats]);

  // Advance to the next instruction once the current turn has actually been reached.
  useEffect(() => {
    if (!isNavigating || navPhase !== 'driving') return;
    const next = roadManeuvers[maneuverIndex];
    if (!next?.coordinate) return;
    const metersToTurn = getDistanceInMeters(
      userCoord.latitude,
      userCoord.longitude,
      next.coordinate.latitude,
      next.coordinate.longitude
    );
    if (metersToTurn <= MANEUVER_REACHED_METERS && maneuverIndex < roadManeuvers.length - 1) {
      setManeuverIndex(maneuverIndex + 1);
    }
  }, [isNavigating, navPhase, roadManeuvers, maneuverIndex, userCoord.latitude, userCoord.longitude]);

  // Arrival: hand over to the walking leg once the car is really at the parking spot.
  useEffect(() => {
    if (!isNavigating || navPhase !== 'driving' || !optimalSpot || !destination) return;
    const metersToSpot = getDistanceInMeters(
      userCoord.latitude,
      userCoord.longitude,
      optimalSpot.coordinate.latitude,
      optimalSpot.coordinate.longitude
    );
    if (metersToSpot > ARRIVAL_RADIUS_METERS) return;

    setNavPhase('walking');
    voiceGuidance.speakTurnManeuver(
      {
        instruction: 'You have arrived at your parking destination.',
        street: optimalSpot.title,
        distanceText: '',
        icon: '🏁',
      },
      isVoiceMuted
    );
    Alert.alert(
      '🅿️ Arrived!',
      `You have reached ${optimalSpot.title}.\nNow walking ${optimalSpot.distanceToDestMeters}m to ${destination.name}.`
    );
  }, [isNavigating, navPhase, userCoord.latitude, userCoord.longitude, optimalSpot, destination, isVoiceMuted]);

  // Keep the 3D cockpit camera on the real position while navigating.
  useEffect(() => {
    if (!isNavigating) return;
    const isDriving = navPhase === 'driving';
    const nextTurn = roadManeuvers[maneuverIndex]?.coordinate;
    const gpsHeading = location?.coords.heading;
    // GPS heading is null or negative when standing still; aim at the next turn instead.
    const heading =
      typeof gpsHeading === 'number' && gpsHeading >= 0
        ? gpsHeading
        : nextTurn
        ? calculateBearing(userCoord, nextTurn)
        : 0;

    mapRef.current?.animateCamera(
      {
        center: userCoord,
        pitch: isDriving ? 60 : 45,
        heading,
        altitude: isDriving ? 300 : 250,
        zoom: isDriving ? 18.5 : 18,
      },
      { duration: 1000 }
    );
  }, [isNavigating, navPhase, location, maneuverIndex, roadManeuvers]);

  // Real-time CJIB Traffic Fine Calculation
  const speedAlert: SpeedAlert = useMemo(() => {
    return calculateSpeedFine(currentSpeed, speedLimit);
  }, [currentSpeed, speedLimit]);

  // Real-time Camera Radar Scanner & Speed Limit Adaptation
  useEffect(() => {
    const alert = getUpcomingCameraWarning(userCoord, 1500);
    setCameraWarning(alert);

    if (alert) {
      setSpeedLimit(alert.camera.speedLimit);
    } else if (isNavigating) {
      // Match a Dutch road number (A10, N201), not merely the letter "a" in a street name.
      const isHighway =
        /\b[AN]\d{1,3}\b/i.test(currentManeuver.street) ||
        currentManeuver.instruction.toLowerCase().includes('highway') ||
        currentManeuver.instruction.toLowerCase().includes('snelweg');
      setSpeedLimit(isHighway ? 100 : 50);
    }
  }, [userCoord.latitude, userCoord.longitude, isNavigating, currentManeuver.street, currentManeuver.instruction]);

  // --- Voice Guidance (TTS) Notifications ---

  // 1. Announce Turn-by-Turn Maneuver when step changes
  useEffect(() => {
    if (isNavigating && currentManeuver) {
      voiceGuidance.speakTurnManeuver(currentManeuver, isVoiceMuted);
    }
  }, [isNavigating, currentManeuver, isVoiceMuted]);

  // 2. Announce Speed Camera Alert & Urgent Slow Down Prompt
  useEffect(() => {
    if (isNavigating && cameraWarning) {
      voiceGuidance.speakCameraWarning(cameraWarning, currentSpeed, isVoiceMuted);
    }
  }, [isNavigating, cameraWarning, currentSpeed, isVoiceMuted]);

  // 3. Announce Speed Limit Changes
  useEffect(() => {
    if (isNavigating && speedLimit) {
      voiceGuidance.speakSpeedLimitChange(speedLimit, isVoiceMuted);
    }
  }, [isNavigating, speedLimit, isVoiceMuted]);

  // Handle Mute Toggle with instantaneous audio cutoff
  const handleToggleVoice = () => {
    setIsVoiceMuted((prev) => {
      const next = !prev;
      if (next) {
        voiceGuidance.stop();
      }
      return next;
    });
  };

  // Interactive Speed Cycle Tester (Tap speedometer to test fine risk!)
  const handleCycleSpeedTest = () => {
    setCurrentSpeed((prev) => {
      if (prev <= speedLimit) {
        return speedLimit + 6; // Minor overspeed (+6 km/h warning)
      } else if (prev < speedLimit + 14) {
        return speedLimit + 18; // Fine risk! (+18 km/h, €210 boete)
      } else if (prev < speedLimit + 25) {
        return speedLimit + 32; // Critical fine risk! (+32 km/h, €540 boete)
      }
      return Math.max(30, speedLimit - 5); // Return to safe speed
    });
  };

  // Center to user/vehicle location
  const handleRecenter = () => {
    const target = userCoord;
    if (mapRef.current) {
      if (isNavigating) {
        mapRef.current.animateCamera(
          { center: target, pitch: 60, heading: 0, altitude: 300, zoom: 18.5 },
          { duration: 600 }
        );
      } else {
        mapRef.current.animateToRegion(
          {
            latitude: target.latitude,
            longitude: target.longitude,
            latitudeDelta: 0.008,
            longitudeDelta: 0.008,
          },
          600
        );
      }
    }
  };

  // Start In-App Turn-By-Turn Navigation. The car marker, the camera and the
  // instructions all follow the real GPS position - nothing here is simulated.
  const handleStartInAppNavigation = () => {
    if (!destination || !optimalSpot || drivingPolyline.length === 0) return;
    setIsNavigating(true);
    setNavPhase('driving');
    setManeuverIndex(0);
  };

  const handleStopNavigation = () => {
    voiceGuidance.reset();
    setIsNavigating(false);
    setNavPhase('driving');
    setManeuverIndex(0);

    mapRef.current?.animateCamera(
      { center: userCoord, pitch: 0, heading: 0, altitude: 1200, zoom: 16 },
      { duration: 800 }
    );
  };

  const handleClearDestination = () => {
    voiceGuidance.reset();
    hasFittedRouteForDest.current = null;
    setDestination(null);
    setOptimalSpot(null);
    setSelectedSpot(null);
    setAvailableDriveRoutes([]);
    setSelectedDriveRoute(null);
    setDrivingPolyline([]);
    setWalkingPolyline([]);
    setIsNavigating(false);
    setManeuverIndex(0);

    mapRef.current?.animateCamera(
      { center: userCoord, pitch: 0, heading: 0, altitude: 1200, zoom: 15 },
      { duration: 600 }
    );
  };

  return (
    <View style={styles.container}>
      <StatusBar barStyle="light-content" />

      {/* 1. MAP VIEW (Using StyleSheet.absoluteFill) */}
      <MapView
        ref={mapRef}
        style={StyleSheet.absoluteFill}
        initialRegion={region}
        mapType={mapType}
        showsTraffic={showTraffic}
        showsUserLocation={!isNavigating}
        showsMyLocationButton={false}
        showsCompass={true}
        showsScale={true}
        showsBuildings={true}
        showsPointsOfInterests={true}
        scrollEnabled={true}
        zoomEnabled={true}
        rotateEnabled={true}
        pitchEnabled={true}
        onPoiClick={(e) => {
          if (!isNavigating) {
            lastPoiClickTimestamp.current = Date.now();
            const { name, coordinate, placeId } = e.nativeEvent;
            setSelectedPoi({
              id: placeId || `poi_${Date.now()}`,
              name: name || 'Interessante Locatie',
              subtitle: 'Locatie op de kaart • Tik om te navigeren',
              coordinate: {
                latitude: coordinate.latitude,
                longitude: coordinate.longitude,
              },
            });
            setSelectedSpot(null);
            Keyboard.dismiss();
          }
        }}
        onPress={async (e) => {
          if (isNavigating) return;
          Keyboard.dismiss();

          // Prevent double fire if onPoiClick just ran
          if (Date.now() - lastPoiClickTimestamp.current < 600) {
            return;
          }

          // If a POI preview is already displayed, tap outside dismisses it
          if (selectedPoi) {
            setSelectedPoi(null);
            setSelectedSpot(null);
            return;
          }
          setSelectedSpot(null);

          // Apple Maps / iOS native icon & map tap detection:
          // Apple MapKit embeds POIs into the base vector tiles. Tapping them emits onPress with coordinate.
          // Reverse-geocoding the tapped coordinate with iOS CLGeocoder resolves the venue/business name.
          const coord = e.nativeEvent?.coordinate;
          if (coord) {
            try {
              const geocoded = await Location.reverseGeocodeAsync(coord);
              if (geocoded && geocoded.length > 0) {
                const p = geocoded[0];
                const venueName = p.name || p.street || 'Gekozen Locatie';
                const subtitleParts = [p.street, p.city].filter(Boolean);
                const subtitle =
                  subtitleParts.length > 0 ? subtitleParts.join(', ') : 'Locatie op de kaart';

                setSelectedPoi({
                  id: `apple_map_poi_${coord.latitude.toFixed(5)}_${coord.longitude.toFixed(5)}`,
                  name: venueName,
                  subtitle,
                  city: p.city || undefined,
                  coordinate: coord,
                });
              }
            } catch {
              // Silently ignore geocoding failure
            }
          }
        }}
      >
        {/* 0. THE SCRATCH MAP (FOG OF WAR) OVERLAY */}
        {showScratchMap && (
          <ScratchMapOverlay exploredGeometry={exploredGeometry} />
        )}

        {/* 750m Scan Circle around Destination */}
        {!isNavigating && (
          <Circle
            center={scanCenter}
            radius={PARKING_SEARCH_RADIUS_METERS}
            strokeWidth={2}
            strokeColor="rgba(59, 130, 246, 0.7)"
            fillColor="rgba(59, 130, 246, 0.06)"
          />
        )}

        {/* Real Road-Following Polylines with Live Traffic alternatives */}
        {destination && optimalSpot && (
          <>
            {/* Alternative Driving Corridors (Muted Slate with dash) */}
            {!isNavigating &&
              availableDriveRoutes
                .filter((r) => r.id !== selectedDriveRoute?.id)
                .map((altRoute) => (
                  <Polyline
                    key={altRoute.id}
                    coordinates={altRoute.coordinates}
                    strokeColor="#94a3b8"
                    strokeWidth={4}
                    lineDashPattern={[6, 3]}
                    zIndex={10}
                  />
                ))}

            {/* Selected Most Efficient Driving Route (Vibrant Royal Blue) */}
            <Polyline
              coordinates={drivingPolyline}
              strokeColor="#2563eb"
              strokeWidth={isNavigating ? 7 : 6}
              zIndex={20}
            />

            {/* Walking Route: Sidewalks & Pedestrian Paths to Destination */}
            <Polyline
              coordinates={walkingPolyline}
              strokeColor="#10b981"
              strokeWidth={4}
              lineDashPattern={[6, 4]}
              zIndex={25}
            />
          </>
        )}

        {/* Destination Target Marker */}
        {destination && (
          <Marker coordinate={destination.coordinate} title={destination.name}>
            <View style={styles.destinationMarker}>
              <Text style={styles.destMarkerIcon}>🏁</Text>
            </View>
          </Marker>
        )}

        {/* Optimal Free/Cheapest Parking Spot Marker */}
        {optimalSpot && (
          <Marker
            coordinate={optimalSpot.coordinate}
            title={optimalSpot.title}
            description={optimalSpot.badge}
            zIndex={30}
          >
            <View style={[styles.parkingSpotMarker, { backgroundColor: optimalSpot.color }]}>
              <Text style={styles.parkingSpotText}>{optimalSpot.label}</Text>
            </View>
            <View style={[styles.markerArrow, { borderTopColor: optimalSpot.color }]} />
          </Marker>
        )}

        {/* Active Vehicle Marker during In-App Navigation */}
        {isNavigating && (
          <Marker coordinate={userCoord} zIndex={40} anchor={{ x: 0.5, y: 0.5 }}>
            <View style={styles.activeVehicleMarker}>
              <View style={styles.vehiclePuckGlow} />
              <View style={styles.vehiclePuck}>
                <Text style={styles.vehiclePuckIcon}>
                  {navPhase === 'driving' ? '🚗' : '🚶'}
                </Text>
              </View>
            </View>
          </Marker>
        )}

        {/* Real Speed Cameras & Flitsmeister Radar Traps */}
        {shouldShowCameraIcons &&
          SPEED_CAMERAS.map((cam) => {
            const isTraject = cam.type === 'traject';
            const isMobile = cam.type === 'mobile';
            const isRedLight = cam.type === 'red_light';
            return (
              <Marker
                key={cam.id}
                coordinate={cam.coordinate}
                title={cam.name}
                description={`${cam.road} • Max ${cam.speedLimit} km/h`}
                zIndex={28}
                onPress={() => {
                  Alert.alert(
                    `📸 ${cam.name}`,
                    `${cam.road}\n\nType: ${
                      isTraject
                        ? 'Trajectcontrole'
                        : isMobile
                        ? 'Mobiele Controle'
                        : isRedLight
                        ? 'Roodlicht & Flitser'
                        : 'Vaste Flitspaal'
                    }\nSnelheidslimiet: ${cam.speedLimit} km/h\n\n${cam.description}`
                  );
                }}
              >
                {isMobile ? (
                  // Police inspection: KEEP the emoticon!
                  <View style={styles.policeMarkerBubble}>
                    <Text style={styles.policeMarkerEmoji}>🚓</Text>
                    <View style={styles.cameraMarkerSign}>
                      <Text style={styles.cameraMarkerSignText}>{cam.speedLimit}</Text>
                    </View>
                  </View>
                ) : (
                  // Regular speed camera / trajectcontrole: REMOVE emoticon, show authentic European speed limit sign!
                  <View style={styles.cameraSignOnlyBubble}>
                    <Text style={styles.cameraSignOnlyText}>{cam.speedLimit}</Text>
                  </View>
                )}
              </Marker>
            );
          })}

        {/* Real User & Community Reported Hazards (With Hectometerpaal Badges on Highways) */}
        {reportedHazards.map((h) => {
          const emoji =
            h.category === 'mobile_camera'
              ? '📸'
              : h.category === 'parking_warden'
              ? '👮'
              : h.category === 'accident'
              ? '🚗'
              : h.category === 'road_work'
              ? '🚧'
              : h.category === 'traffic_jam'
              ? '🚙'
              : '⚠️';

          return (
            <Marker
              key={h.id}
              coordinate={h.coordinate}
              title={`⚠️ ${h.title}`}
              description={`${h.roadName}${h.note ? ` • ${h.note}` : ''}`}
              zIndex={30}
              onPress={() => handlePressHazard(h)}
            >
              <View style={styles.hazardMarkerWrapper}>
                <View style={styles.hazardMarkerBubble}>
                  <Text style={styles.hazardMarkerEmoji}>{emoji}</Text>
                </View>
                {h.hectometerPost ? (
                  <View style={styles.hectoMarkerBadge}>
                    <Text style={styles.hectoMarkerBadgeText}>
                      {h.hectometerPost.road} {h.hectometerPost.hectometer.toFixed(1)} {h.hectometerPost.carriageway}
                    </Text>
                  </View>
                ) : (
                  <View style={styles.streetHazardBadge}>
                    <Text style={styles.streetHazardBadgeText}>LIVE</Text>
                  </View>
                )}
              </View>
            </Marker>
          );
        })}

      </MapView>

      {/* 1B. POI ACTION PREVIEW CARD (When any Cafe, Restaurant, or Map POI is Tapped) */}
      {!isNavigating && !destination && selectedPoi && (
        <PoiPreviewCard
          place={selectedPoi}
          userLocation={userCoord}
          isFavorite={isFavorite(selectedPoi, favoritesList)}
          onNavigate={handleNavigateToPoi}
          onToggleFavorite={handleToggleFavoritePoi}
          onClose={() => setSelectedPoi(null)}
        />
      )}

      {/* 2. BOTTOM SEARCH BAR & DRAWER (Slide up for recents & favorites) */}
      {!isNavigating && !destination && !selectedPoi && (
        <SearchBar
          currentDestination={destination}
          userLocation={userCoord}
          onSelectDestination={setDestination}
          onClearDestination={handleClearDestination}
        />
      )}

      {/* 2B. FLOATING RADAR WARNING (When driving in passive radar mode) */}
      {!isNavigating && cameraWarning && (
        <View style={[styles.floatingRadarPill, cameraWarning.isUrgent && styles.floatingRadarPillUrgent]}>
          <Text style={styles.floatingRadarEmoji}>
            {cameraWarning.camera.type === 'traject' ? '⏱️' : cameraWarning.camera.type === 'mobile' ? '🚓' : '📸'}
          </Text>
          {cameraWarning.camera.type === 'mobile' ? (
            <Text style={styles.floatingRadarEmoji}>🚓</Text>
          ) : (
            <View style={styles.floatingRadarSign}>
              <Text style={styles.floatingRadarSignText}>{cameraWarning.camera.speedLimit}</Text>
            </View>
          )}
          <Text style={styles.floatingRadarText} numberOfLines={1}>
            {cameraWarning.camera.name} ({cameraWarning.distanceMeters}m) • Max {cameraWarning.camera.speedLimit} km/h
          </Text>
        </View>
      )}

      {/* 3. CLUTTER-FREE MAP CONTROLS (Standalone Re-center + Separate Tools Menu) */}
      <MapToolsMenu
        mapType={mapType}
        showTraffic={showTraffic}
        showScratchMap={showScratchMap}
        cameraDisplayMode={cameraDisplayMode}
        onToggleMapType={() => setMapType((p) => (p === 'standard' ? 'satellite' : 'standard'))}
        onToggleTraffic={() => setShowTraffic((p) => !p)}
        onToggleScratchMap={handleToggleScratchMap}
        onCycleCameraDisplayMode={handleCycleCameraDisplayMode}
        onOpenHazardReport={() => setIsHazardModalVisible(true)}
        onOpenMemeShake={() => setIsMemeVisible(true)}
        onRecenter={handleRecenter}
        bottomOffset={isNavigating ? 140 : destination ? 260 : selectedPoi ? 190 : 100}
      />

      {/* 4. OVERVIEW ROUTE DRAWER (When Destination is Set) */}
      {!isNavigating && destination && optimalSpot && (
        <RouteDrawer
          destination={destination}
          optimalSpot={optimalSpot}
          selectedRoute={selectedDriveRoute}
          availableRoutes={availableDriveRoutes}
          onSelectRoute={handleSelectDriveRoute}
          onStartNavigation={handleStartInAppNavigation}
          onCancel={handleClearDestination}
        />
      )}

      {/* 5. IN-APP TURN-BY-TURN NAVIGATION HUD (With Flitsers & Fine Risk Warnings) */}
      {isNavigating && destination && optimalSpot && (
        <NavigationHUD
          currentManeuver={currentManeuver}
          currentSpeed={currentSpeed}
          speedLimit={speedLimit}
          speedAlert={speedAlert}
          cameraWarning={cameraWarning}
          drivingMinutes={drivingStats.min}
          navPhase={navPhase}
          optimalSpot={optimalSpot}
          destination={destination}
          isVoiceMuted={isVoiceMuted}
          onToggleVoice={handleToggleVoice}
          onEndNavigation={handleStopNavigation}
          onCycleSpeedTest={handleCycleSpeedTest}
        />
      )}

      {/* 6. REAL-TIME HAZARD REPORT MODAL (With Dutch Hectometerpaaltjes Support) */}
      <HazardReportModal
        visible={isHazardModalVisible}
        userLocation={userCoord}
        onClose={() => setIsHazardModalVisible(false)}
        onSubmitHazard={handleSubmitHazard}
      />

      {/* 7. EASTER EGG: 6 & 7 SHAKING MEME MODAL (Triggered by shaking the screen) */}
      <MemeShakeModal
        visible={isMemeVisible}
        onClose={() => setIsMemeVisible(false)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#0f172a',
  },
  destinationMarker: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#0f172a',
    borderWidth: 2,
    borderColor: '#ffffff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  destMarkerIcon: {
    fontSize: 16,
  },
  parkingSpotMarker: {
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 12,
    borderWidth: 2,
    borderColor: '#ffffff',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 4,
    elevation: 6,
  },
  parkingSpotText: {
    color: '#ffffff',
    fontSize: 10,
    fontWeight: '900',
  },
  markerArrow: {
    width: 0,
    height: 0,
    alignSelf: 'center',
    borderLeftWidth: 5,
    borderRightWidth: 5,
    borderTopWidth: 5,
    borderLeftColor: 'transparent',
    borderRightColor: 'transparent',
  },
  activeVehicleMarker: {
    alignItems: 'center',
    justifyContent: 'center',
  },
  vehiclePuckGlow: {
    position: 'absolute',
    width: 44,
    height: 44,
    borderRadius: 22,
    backgroundColor: 'rgba(56, 189, 248, 0.3)',
  },
  vehiclePuck: {
    width: 32,
    height: 32,
    borderRadius: 16,
    backgroundColor: '#ffffff',
    borderWidth: 2,
    borderColor: '#0284c7',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.3,
    shadowRadius: 4,
    elevation: 5,
  },
  vehiclePuckIcon: {
    fontSize: 16,
  },
  cameraMarkerBubble: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1e1b4b',
    borderWidth: 2,
    borderColor: '#6366f1',
    borderRadius: 14,
    paddingHorizontal: 6,
    paddingVertical: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.35,
    shadowRadius: 4,
    elevation: 6,
  },
  cameraMarkerMobile: {
    backgroundColor: '#450a0a',
    borderColor: '#ef4444',
  },
  cameraMarkerEmoji: {
    fontSize: 14,
    marginRight: 4,
  },
  cameraMarkerSign: {
    width: 20,
    height: 20,
    borderRadius: 10,
    backgroundColor: '#ffffff',
    borderWidth: 1.5,
    borderColor: '#dc2626',
    alignItems: 'center',
    justifyContent: 'center',
  },
  cameraMarkerSignText: {
    fontSize: 8,
    fontWeight: '900',
    color: '#000000',
  },
  policeMarkerBubble: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#1e3a8a',
    borderWidth: 2,
    borderColor: '#3b82f6',
    borderRadius: 14,
    paddingHorizontal: 6,
    paddingVertical: 3,
    shadowColor: '#1d4ed8',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.45,
    shadowRadius: 5,
    elevation: 7,
  },
  policeMarkerEmoji: {
    fontSize: 14,
    marginRight: 4,
  },
  cameraSignOnlyBubble: {
    width: 28,
    height: 28,
    borderRadius: 14,
    backgroundColor: '#ffffff',
    borderWidth: 3,
    borderColor: '#ef4444',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.35,
    shadowRadius: 4,
    elevation: 6,
  },
  cameraSignOnlyText: {
    fontSize: 11,
    fontWeight: '900',
    color: '#0f172a',
  },
  floatingRadarSign: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: '#ffffff',
    borderWidth: 2,
    borderColor: '#ef4444',
    alignItems: 'center',
    justifyContent: 'center',
    marginRight: 8,
  },
  floatingRadarSignText: {
    fontSize: 9,
    fontWeight: '900',
    color: '#0f172a',
  },
  floatingRadarPill: {
    position: 'absolute',
    top: Platform.OS === 'android' ? 52 : 62,
    alignSelf: 'center',
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: 'rgba(30, 27, 75, 0.95)',
    borderWidth: 1.5,
    borderColor: '#6366f1',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 20,
    shadowColor: '#4f46e5',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.4,
    shadowRadius: 8,
    elevation: 8,
    zIndex: 35,
    maxWidth: '90%',
  },
  floatingRadarPillUrgent: {
    backgroundColor: 'rgba(127, 29, 29, 0.95)',
    borderColor: '#ef4444',
    shadowColor: '#ef4444',
  },
  floatingRadarEmoji: {
    fontSize: 15,
    marginRight: 6,
  },
  floatingRadarText: {
    fontSize: 11,
    fontWeight: '800',
    color: '#ffffff',
  },
  hazardMarkerWrapper: {
    alignItems: 'center',
  },
  hazardMarkerBubble: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: '#ffffff',
    borderWidth: 2,
    borderColor: '#ef4444',
    alignItems: 'center',
    justifyContent: 'center',
    shadowColor: '#ef4444',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.35,
    shadowRadius: 5,
    elevation: 5,
  },
  hazardMarkerEmoji: {
    fontSize: 17,
  },
  hectoMarkerBadge: {
    backgroundColor: '#056636',
    borderWidth: 1.2,
    borderColor: '#044e29',
    borderRadius: 5,
    paddingHorizontal: 5,
    paddingVertical: 1.5,
    marginTop: 3,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 1 },
    shadowOpacity: 0.25,
    shadowRadius: 3,
    elevation: 3,
  },
  hectoMarkerBadgeText: {
    fontSize: 8,
    fontWeight: '900',
    color: '#ffffff',
    letterSpacing: 0.4,
  },
  streetHazardBadge: {
    backgroundColor: '#ef4444',
    borderRadius: 5,
    paddingHorizontal: 4,
    paddingVertical: 1,
    marginTop: 2,
  },
  streetHazardBadgeText: {
    fontSize: 7,
    fontWeight: '900',
    color: '#ffffff',
  },
});
