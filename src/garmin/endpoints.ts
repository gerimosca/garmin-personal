/**
 * Undocumented Garmin Connect endpoints not wrapped by the `garmin-connect`
 * npm package. Paths confirmed against the open-source `python-garminconnect`
 * project (github.com/cyberjunky/python-garminconnect), which mirrors what
 * the official Garmin Connect web app and mobile app call.
 *
 * All paths are relative to GC_API (https://connectapi.garmin.com).
 * Call them via GarminClient#rawGet() in client.ts.
 */
export const RAW_ENDPOINTS = {
  /** GET .../hrv-service/hrv/daily/{start}/{end} */
  hrvRange: (start: string, end: string) => `/hrv-service/hrv/daily/${start}/${end}`,
  /** GET .../hrv-service/hrv/{date} */
  hrvDay: (date: string) => `/hrv-service/hrv/${date}`,

  /** GET .../wellness-service/wellness/dailyStress/{date} */
  stressDay: (date: string) => `/wellness-service/wellness/dailyStress/${date}`,

  /** GET .../usersummary-service/stats/stress/daily/{start}/{end} */
  stressRange: (start: string, end: string) =>
    `/usersummary-service/stats/stress/daily/${start}/${end}`,

  /** GET .../usersummary-service/stats/bodybattery/daily/{start}/{end} */
  bodyBatteryRange: (start: string, end: string) =>
    `/usersummary-service/stats/bodybattery/daily/${start}/${end}`,

  /** GET .../usersummary-service/stats/respiration/daily/{start}/{end} */
  respirationRange: (start: string, end: string) =>
    `/usersummary-service/stats/respiration/daily/${start}/${end}`,

  /** GET .../wellness-service/wellness/daily/spo2/{date} */
  spo2Day: (date: string) => `/wellness-service/wellness/daily/spo2/${date}`,

  /** GET .../metrics-service/metrics/trainingreadiness/{date} */
  trainingReadinessDay: (date: string) => `/metrics-service/metrics/trainingreadiness/${date}`,

  /** GET .../metrics-service/metrics/trainingstatus/aggregated/{date} */
  trainingStatusDay: (date: string) => `/metrics-service/metrics/trainingstatus/aggregated/${date}`,

  /** GET .../metrics-service/metrics/maxmet/latest/{date}  (VO2max) */
  maxMetLatest: (date: string) => `/metrics-service/metrics/maxmet/latest/${date}`,

  /** GET .../usersummary-service/usersummary/daily/{displayName}?calendarDate= */
  dailySummary: (displayName: string, date: string) =>
    `/usersummary-service/usersummary/daily/${displayName}?calendarDate=${date}`,

  /** GET .../wellness-service/wellness/dailyHeartRate/{displayName}?date= (resting HR etc.) */
  dailyHeartRate: (displayName: string, date: string) =>
    `/wellness-service/wellness/dailyHeartRate/${displayName}?date=${date}`,

  /** POST .../workout-service/schedule/{workoutId}  body: { date: 'YYYY-MM-DD' } */
  scheduleWorkout: (workoutId: string | number) => `/workout-service/schedule/${workoutId}`,

  /** DELETE .../workout-service/schedule/{scheduledWorkoutId} */
  unscheduleWorkout: (scheduledWorkoutId: string | number) =>
    `/workout-service/schedule/${scheduledWorkoutId}`,

  /** GET .../workout-service/schedule/workoutScheduleByPeriod?startDate&endDate */
  scheduledWorkoutsByPeriod: (start: string, end: string) =>
    `/workout-service/schedule/workoutScheduleByPeriod?startDate=${start}&endDate=${end}`,
} as const;
